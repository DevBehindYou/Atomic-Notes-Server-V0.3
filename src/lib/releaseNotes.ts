import type { Db } from 'mongodb';
import { z } from 'zod';
import { httpError } from './httpError.js';

export const releasePlatform = z.enum(['android', 'ios', 'web']);
export const releaseVersion = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/);
export const versionKey = (value: string) => value.split('.').map(part => part.padStart(5, '0')).join('.');
const releaseId = (p: string, v: string) => p + ':' + versionKey(v);
const approvedLegacy = new Set(['2.03.4', '2.03.5']);

function approvedDestination(p: string, v: string, destination: string | null) {
  if (destination === null) return true;
  if (p === 'android') {
    return destination === `https://github.com/DevBehindYou/Atomic-Notes-App-V0.3/releases/tag/v${v}` ||
      (approvedLegacy.has(v) && destination === `https://github.com/DevBehindYou/Atomic-Notes-App-V0.2/releases/tag/v${v}`);
  }
  return p === 'web' && destination === 'https://atomic-notes-webapp-staging.vercel.app/';
}

const publish = z.strictObject({
  action: z.literal('publish'),
  platform: releasePlatform,
  version: releaseVersion,
  minimum_version: releaseVersion,
  title: z.string().trim().min(1).max(100),
  notes: z.string().trim().min(1).max(4000),
  download_url: z.string().max(256).nullable(),
});
const list = z.strictObject({ platform: releasePlatform, before: releaseVersion.optional() });
export const releaseList = list;
export const releaseCommand = z.discriminatedUnion('action', [
  list.extend({ action: z.literal('list') }),
  publish,
  z.strictObject({ action: z.literal('withdraw'), platform: releasePlatform, version: releaseVersion }),
]);

type Release = Omit<z.output<typeof publish>, 'action'>;
type StoredRelease = Release & { _id: string; publishedAt: Date; withdrawnAt?: Date };
const releases = (db: Db) => db.collection<StoredRelease>('release_notes');
const pageSize = 20;

export async function findPublishedRelease(db: Db, platform: string, version: string) {
  return releases(db).findOne({ _id: releaseId(platform, version), withdrawnAt: { $exists: false } });
}

function wire(row: StoredRelease) {
  const { platform, version, minimum_version, title, notes, download_url, publishedAt, withdrawnAt } = row;
  return {
    platform, version, minimum_version, title, notes, download_url,
    published_at: publishedAt.toISOString(),
    withdrawn_at: withdrawnAt?.toISOString() ?? null,
  };
}

export async function listReleaseNotes(db: Db, { platform, before }: z.output<typeof list>, includeWithdrawn = false) {
  const prefix = platform + ':';
  const rows = await releases(db).find({
    _id: { $gte: prefix, $lt: before ? releaseId(platform, before) : prefix + '~' },
    ...(!includeWithdrawn && { withdrawnAt: { $exists: false } }),
  }).sort({ _id: -1 }).limit(pageSize + 1).toArray();
  return {
    releases: rows.slice(0, pageSize).map(wire),
    next_before: rows.length > pageSize ? rows[pageSize - 1].version : null,
  };
}

export async function manageReleaseNotes(db: Db, input: z.output<typeof releaseCommand>) {
  if (input.action === 'list') return listReleaseNotes(db, input, true);
  const _id = releaseId(input.platform, input.version);
  const collection = releases(db);
  if (input.action === 'withdraw') {
    const row = await collection.findOneAndUpdate({ _id }, [{
      $set: { withdrawnAt: { $ifNull: ['$withdrawnAt', new Date()] } },
    }], { returnDocument: 'after', writeConcern: { w: 'majority' } });
    if (!row) throw httpError('release_not_found', 409);
    return { release: wire(row) };
  }
  if (versionKey(input.minimum_version) > versionKey(input.version)) throw httpError('minimum_exceeds_release', 409);
  if (!approvedDestination(input.platform, input.version, input.download_url)) throw httpError('invalid_release_destination', 409);
  const { action: _, ...content } = input;
  const record = { ...content, _id, publishedAt: new Date() };
  try {
    await collection.insertOne(record, { writeConcern: { w: 'majority' } });
    return { release: wire(record) };
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const previous = await collection.findOne({ _id });
    if (!previous || previous.withdrawnAt || !Object.entries(content).every(
      ([key, value]) => previous[key as keyof Release] === value,
    )) throw httpError('release_version_exists', 409);
    return { release: wire(previous) };
  }
}
