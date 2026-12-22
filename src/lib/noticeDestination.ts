export const CAMPAIGN_DESTINATIONS = [
  'https://atomic-notes.devbehindyou.com/',
  'https://atomic-notes.devbehindyou.com/updates',
] as const;

const COMMUNITY_DESTINATIONS: ReadonlySet<string> = new Set([
  ...CAMPAIGN_DESTINATIONS,
  'https://atomic-notes.devbehindyou.com',
  'https://atomic-notes.devbehindyou.com/support-atomic-notes',
  'https://atomic-notes-community.vercel.app/support-atomic-notes',
]);

const APP_DESTINATIONS: ReadonlySet<string> = new Set(['/energypage', '/atomic-energy', '/energy']);

type NoticeAction = { action?: string | null; actionUrl?: string | null };

export function validNoticeAction({ action, actionUrl }: NoticeAction, appOnly: boolean) {
  if (action == null && actionUrl == null) return true;
  return Boolean(action?.trim()) && typeof actionUrl === 'string' &&
    (COMMUNITY_DESTINATIONS.has(actionUrl) || (appOnly && APP_DESTINATIONS.has(actionUrl)));
}

export function noticeActionWire(notice: NoticeAction, appOnly: boolean) {
  return validNoticeAction(notice, appOnly)
    ? { action: notice.action ?? null, action_url: notice.actionUrl ?? null }
    : { action: null, action_url: null };
}
