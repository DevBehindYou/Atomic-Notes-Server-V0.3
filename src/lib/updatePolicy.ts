import type { Db } from 'mongodb';
import { z } from 'zod';
import { httpError } from './httpError.js';
import { findPublishedRelease, releasePlatform, releaseVersion, versionKey } from './releaseNotes.js';

const ruleSchema = z.strictObject({
  platform: releasePlatform,
  release_version: releaseVersion,
  from_version: releaseVersion,
  mode: z.enum(['optional', 'required']),
  rollout_percent: z.number().int().min(1).max(100),
});
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
const bucket = z.number().int().min(0).max(99);
export const updateCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read'), platform: releasePlatform }),
  z.strictObject({ action: z.literal('preview'), rule: ruleSchema, client_version: releaseVersion, bucket }),
  z.strictObject({ action: z.literal('set'), rule: ruleSchema, expected_revision: revision }),
  z.strictObject({ action: z.literal('clear'), platform: releasePlatform, expected_revision: revision }),
]);
export const updateQuery = z.strictObject({
  platform: releasePlatform,
  client_version: releaseVersion,
  bucket: z.string().regex(/^\d{1,2}$/).transform(Number),
});

type Rule = z.output<typeof ruleSchema>;
type Policy = { _id: Rule['platform']; revision: number; rule: Rule | null };
type Sample = { client_version: string; bucket: number };
type Release = NonNullable<Awaited<ReturnType<typeof findPublishedRelease>>>;
const policies = (db: Db) => db.collection<Policy>('update_policies');
const current = { status: 'current' } as const;
const majority = { writeConcern: { w: 'majority' as const } };

function decide(rule: Rule, release: Release, sample: Sample) {
  const installed = versionKey(sample.client_version);
  if (!release.download_url || installed < versionKey(rule.from_version) ||
      installed >= versionKey(release.version) || sample.bucket >= rule.rollout_percent) return current;
  return {
    status: rule.mode === 'required' && installed < versionKey(release.minimum_version) ? 'required' : 'optional',
    release_version: release.version,
    download_url: release.download_url,
  };
}

async function readPolicy(db: Db, platform: Rule['platform']) {
  const stored = await policies(db).findOne({ _id: platform });
  return { revision: stored?.revision ?? 0, rule: stored?.rule ?? null };
}

export async function checkUpdate(db: Db, sample: z.output<typeof updateQuery>) {
  const { rule } = await readPolicy(db, sample.platform);
  if (!rule) return current;
  const release = await findPublishedRelease(db, rule.platform, rule.release_version);
  return release ? decide(rule, release, sample) : current;
}

async function eligibleRelease(db: Db, rule: Rule) {
  const release = await findPublishedRelease(db, rule.platform, rule.release_version);
  if (!release) throw httpError('release_not_found', 409);
  if (!release.download_url) throw httpError('release_destination_required', 409);
  const from = versionKey(rule.from_version);
  if (from >= versionKey(release.version) ||
      (rule.mode === 'required' && from >= versionKey(release.minimum_version))) {
    throw httpError('invalid_update_range', 409);
  }
  return release;
}

export async function manageUpdatePolicy(db: Db, input: z.output<typeof updateCommand>) {
  if (input.action === 'read') return readPolicy(db, input.platform);
  if (input.action === 'preview') return decide(input.rule, await eligibleRelease(db, input.rule), input);

  let rule: Rule | null = null;
  let platform: Rule['platform'];
  if (input.action === 'set') {
    const release = await eligibleRelease(db, input.rule);
    rule = { ...input.rule, release_version: release.version };
    platform = rule.platform;
  } else {
    platform = input.platform;
  }
  const next = { revision: input.expected_revision + 1, rule };
  const collection = policies(db);
  if (input.expected_revision === 0) {
    try {
      await collection.insertOne({ _id: platform, ...next }, majority);
      return next;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
  } else {
    const result = await collection.updateOne(
      { _id: platform, revision: input.expected_revision }, { $set: next }, majority,
    );
    if (result.matchedCount === 1) return next;
  }
  throw httpError('update_revision_conflict', 409);
}
