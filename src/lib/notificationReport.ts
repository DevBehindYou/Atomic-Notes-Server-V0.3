import type { Db } from 'mongodb';
import { collections, type NotificationDoc } from '../db/collections.js';

type Count = { _id: string; n: number };
type CampaignCount = {
  _id: string;
  accepted: number;
  opened: number;
  read: number;
  dismissed: number;
  acknowledged: number;
};

const eventCount = (field: string) => ({ $sum: { $cond: [{ $eq: [{ $type: field }, 'date'] }, 1, 0] } });

/** One aggregate row per campaign, counting events only for committed members. */
export async function deliveryCounts(db: Db, notices: Pick<NotificationDoc, '_id' | 'targetAudience'>[]) {
  const legacy = notices.filter(n => n.targetAudience !== 'campaign').map(n => n._id);
  const campaigns = notices.filter(n => n.targetAudience === 'campaign').map(n => n._id);
  const recipients = collections.notificationRecipients(db);
  const states = collections.notificationStates(db);
  const [legacyRecipients, legacyReads, campaignCounts] = await Promise.all([
    legacy.length ? recipients.aggregate<Count>([
      { $match: { notificationId: { $in: legacy } } },
      { $group: { _id: '$notificationId', n: { $sum: 1 } } },
    ]).toArray() : [],
    legacy.length ? states.aggregate<Count>([
      { $match: { notificationId: { $in: legacy }, readAt: { $ne: null } } },
      { $group: { _id: '$notificationId', n: { $sum: 1 } } },
    ]).toArray() : [],
    campaigns.length ? recipients.aggregate<CampaignCount>([
      { $match: { notificationId: { $in: campaigns } } },
      { $project: { notificationId: 1, stateId: { $concat: ['$userId', ':', '$notificationId'] } } },
      { $lookup: { from: states.collectionName, localField: 'stateId', foreignField: '_id', as: 'state' } },
      { $unwind: { path: '$state', preserveNullAndEmptyArrays: true } },
      { $group: {
        _id: '$notificationId',
        accepted: { $sum: 1 },
        opened: eventCount('$state.openedAt'),
        read: eventCount('$state.readAt'),
        dismissed: eventCount('$state.dismissedAt'),
        acknowledged: eventCount('$state.acknowledgedAt'),
      } },
    ]).toArray() : [],
  ]);
  return {
    recipients: new Map(legacyRecipients.map(r => [r._id, r.n])),
    reads: new Map(legacyReads.map(r => [r._id, r.n])),
    campaigns: new Map(campaignCounts.map(r => [r._id, r])),
  };
}
