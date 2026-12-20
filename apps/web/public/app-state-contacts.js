import {
  DEFAULT_FILTERS,
  getChecklistItems,
  getChecklistSummary,
  getContactLabels,
  getDraftPreview,
  getDraftText,
  getPriorityInfo,
  getReminderStatus,
  getReplyState,
  getTimezoneInfo,
  isContactSnoozed,
  normalizeText,
  normalizeTimestamp,
} from './app-state-core.js';

function getMetadata(metadataByContact, contactId) {
  return metadataByContact?.[contactId] || {};
}

function contactMatchesSearch({
  contact,
  draftPreview,
  messagePreview,
  metadata,
  priority,
  checklistSummary,
  tokens,
  now,
}) {
  const timezoneInfo = getTimezoneInfo(metadata, now);
  const checklistSearchText = getChecklistItems(metadata)
    .map((item) => item?.text)
    .filter(Boolean)
    .join(' ');

  const haystack = [
    contact?.name,
    contact?.phone,
    contact?.id,
    metadata?.alias,
    draftPreview,
    messagePreview,
    metadata?.notes,
    metadata?.notePreview,
    metadata?.reminderText,
    getContactLabels(metadata).join(' '),
    priority.label,
    checklistSummary.label,
    checklistSearchText,
    timezoneInfo?.timezone,
    timezoneInfo?.label,
    timezoneInfo?.statusLabel,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return tokens.every((token) => haystack.includes(token));
}

const reminderRanks = { due: 0, upcoming: 1, none: 2 };
const replyRanks = {
  drafting: 0,
  'needs-reply': 1,
  waiting: 2,
  idle: 3,
  snoozed: 4,
};

function compareInboxRows(a, b) {
  // Pinned chats are ordered solely by pin time, including equal or zero pins.
  if (a.pinnedAt != null)
    return b.pinnedAt == null ? -1 : a.pinnedAt - b.pinnedAt;
  if (b.pinnedAt != null) return 1;
  return (
    a.priority - b.priority ||
    b.hasTasks - a.hasTasks ||
    a.reminder - b.reminder ||
    a.reply - b.reply ||
    b.hasDraft - a.hasDraft ||
    b.lastMessageTime - a.lastMessageTime
  );
}

export function getVisibleContacts({
  contacts,
  drafts = {},
  searchQuery = '',
  filters = DEFAULT_FILTERS,
  messagePreviewByContact = {},
  metadataByContact = {},
  messagesByContact = {},
  now = Date.now(),
  inboxOrder = false,
}) {
  const tokens = normalizeText(searchQuery).split(/\s+/).filter(Boolean);
  const mergedFilters = { ...DEFAULT_FILTERS, ...(filters || {}) };
  const visible = [];

  for (const contact of contacts || []) {
    const metadata = getMetadata(metadataByContact, contact.id);
    const priority = getPriorityInfo(metadata);
    const checklistSummary = getChecklistSummary(metadata);
    const reminderStatus = getReminderStatus(metadata, now);
    const replyState = getReplyState({
      contact,
      messages: messagesByContact?.[contact.id] || [],
      drafts,
      metadata,
      contactId: contact.id,
      now,
    });
    const draft = tokens.length
      ? getDraftPreview(drafts, contact.id)
      : getDraftText(drafts, contact.id);

    // A typed search is global: inbox filters and snoozing must not hide a matching chat.
    if (tokens.length) {
      if (
        !contactMatchesSearch({
          contact,
          draftPreview: draft,
          messagePreview: messagePreviewByContact?.[contact.id],
          metadata,
          priority,
          checklistSummary,
          tokens,
          now,
        })
      )
        continue;
    } else {
      if (Boolean(mergedFilters.snoozedOnly) !== (replyState === 'snoozed'))
        continue;
      if (mergedFilters.unreadOnly && !(contact.unreadCount > 0)) continue;
      if (mergedFilters.groupsOnly && contact.type !== 'group') continue;
      if (mergedFilters.draftsOnly && !draft) continue;
      if (
        mergedFilters.pinnedOnly &&
        metadata.pinnedAt == null &&
        contact.pinnedAt == null
      )
        continue;
      if (
        mergedFilters.notesOnly &&
        !normalizeText(metadata.notes || metadata.notePreview)
      )
        continue;
      if (mergedFilters.dueRemindersOnly && reminderStatus !== 'due') continue;
      if (mergedFilters.labelsOnly && !getContactLabels(metadata).length)
        continue;
      if (
        mergedFilters.needsReplyOnly &&
        !['needs-reply', 'drafting'].includes(replyState)
      )
        continue;
      if (mergedFilters.importantOnly && !priority.isImportant) continue;
      if (mergedFilters.tasksOnly && checklistSummary.open === 0) continue;
    }

    // Use this view's filter values directly. No contact lookup during the sort.
    if (inboxOrder) {
      visible.push({
        contact,
        pinnedAt: contact.pinnedAt,
        priority: priority.rank,
        hasTasks: checklistSummary.open > 0,
        reminder: reminderRanks[reminderStatus],
        reply: replyRanks[replyState] ?? 99,
        hasDraft: Boolean(draft),
        lastMessageTime: contact.lastMessageTime || 0,
      });
    } else visible.push(contact);
  }
  return inboxOrder
    ? visible.sort(compareInboxRows).map((row) => row.contact)
    : visible;
}

export function getContactActionSnapshot({
  contact = {},
  drafts = {},
  metadata = {},
  messages = [],
  now = Date.now(),
} = {}) {
  const contactId = contact?.id || '';
  const priority = getPriorityInfo(metadata);
  const checklist = getChecklistSummary(metadata);
  const reminderStatus = getReminderStatus(metadata, now);
  const replyState = getReplyState({
    contact,
    messages,
    drafts,
    metadata,
    contactId,
    now,
  });
  const draft = drafts?.[contactId] || null;
  const hasDraft = Boolean(getDraftText(drafts, contactId));
  const isPinned = metadata?.pinnedAt != null || contact?.pinnedAt != null;
  const isSnoozed = isContactSnoozed(metadata, now);
  const labels = getContactLabels(metadata);
  const timezoneInfo = getTimezoneInfo(metadata, now);
  const unreadCount = Math.max(0, Number(contact?.unreadCount || 0));
  const lastMessageTime =
    normalizeTimestamp(contact?.lastMessageTime) ||
    normalizeTimestamp(messages?.[messages.length - 1]?.timestamp) ||
    0;
  const reminderAt = normalizeTimestamp(metadata?.reminderAt);
  const draftUpdatedAt = normalizeTimestamp(draft?.updatedAt);

  const reasons = [];
  if (reminderStatus === 'due') {
    reasons.push('Reminder due');
  } else if (replyState === 'drafting') {
    reasons.push('Draft reply saved');
  } else if (replyState === 'needs-reply') {
    reasons.push('Needs your reply');
  } else if (replyState === 'waiting') {
    reasons.push('Waiting for them');
  }

  if (checklist.open > 0) {
    reasons.push(
      `${checklist.open} open task${checklist.open === 1 ? '' : 's'}`,
    );
  }

  if (priority.value !== 'normal') {
    reasons.push(`${priority.label} priority`);
  }

  if (hasDraft && !reasons.includes('Draft reply saved')) {
    reasons.push('Draft saved');
  }

  if (timezoneInfo && reasons.length < 3) {
    reasons.push(`${timezoneInfo.localTime} local time`);
  }

  if (labels.length > 0 && reasons.length < 3) {
    reasons.push(labels.slice(0, 2).join(' · '));
  }

  let attentionScore = 0;
  if (reminderStatus === 'due') {
    attentionScore += 130;
  } else if (reminderStatus === 'upcoming') {
    attentionScore += 48;
  }

  if (replyState === 'drafting') {
    attentionScore += 112;
  } else if (replyState === 'needs-reply') {
    attentionScore += 96;
  } else if (replyState === 'waiting') {
    attentionScore += 18;
  }

  attentionScore += checklist.open * 14;
  attentionScore += unreadCount * 4;
  if (priority.value === 'urgent') {
    attentionScore += 52;
  } else if (priority.value === 'high') {
    attentionScore += 36;
  } else if (priority.value === 'low') {
    attentionScore -= 10;
  }

  if (isPinned) {
    attentionScore += 14;
  }
  if (hasDraft) {
    attentionScore += 10;
  }
  if (labels.length > 0) {
    attentionScore += Math.min(10, labels.length * 2);
  }
  if (isSnoozed) {
    attentionScore -= 160;
  }

  return {
    contactId,
    unreadCount,
    hasDraft,
    draftUpdatedAt,
    isPinned,
    isSnoozed,
    priority,
    checklist,
    labels,
    replyState,
    reminderStatus,
    reminderAt,
    timezoneInfo,
    lastMessageTime,
    attentionScore,
    headline: reasons[0] || 'Recent activity',
    summary: reasons.slice(0, 3).join(' • '),
  };
}

export function buildVisitorDashboard({
  contacts = [],
  drafts = {},
  metadataByContact = {},
  messagesByContact = {},
  now = Date.now(),
  maxFocusContacts = 5,
  maxUpcomingReminders = 4,
} = {}) {
  const actionSnapshots = (contacts || []).map((contact) => {
    const metadata = getMetadata(metadataByContact, contact?.id);
    return {
      contact,
      metadata,
      snapshot: getContactActionSnapshot({
        contact,
        drafts,
        metadata,
        messages: messagesByContact?.[contact?.id] || [],
        now,
      }),
    };
  });

  const activeSnapshots = actionSnapshots.filter(
    (entry) => !entry.snapshot.isSnoozed,
  );

  const focusContacts = activeSnapshots
    .filter((entry) => {
      const snapshot = entry.snapshot;
      return (
        snapshot.attentionScore > 0 &&
        (snapshot.replyState === 'drafting' ||
          snapshot.replyState === 'needs-reply' ||
          snapshot.reminderStatus === 'due' ||
          snapshot.checklist.open > 0 ||
          snapshot.priority.isImportant ||
          snapshot.hasDraft)
      );
    })
    .sort((a, b) => {
      if (b.snapshot.attentionScore !== a.snapshot.attentionScore) {
        return b.snapshot.attentionScore - a.snapshot.attentionScore;
      }
      return (
        (b.snapshot.lastMessageTime || 0) - (a.snapshot.lastMessageTime || 0)
      );
    })
    .slice(0, Math.max(1, maxFocusContacts));

  const upcomingReminders = activeSnapshots
    .filter(
      (entry) =>
        entry.snapshot.reminderStatus === 'upcoming' &&
        entry.snapshot.reminderAt,
    )
    .sort((a, b) => {
      if (a.snapshot.reminderAt !== b.snapshot.reminderAt) {
        return a.snapshot.reminderAt - b.snapshot.reminderAt;
      }
      return b.snapshot.attentionScore - a.snapshot.attentionScore;
    })
    .slice(0, Math.max(1, maxUpcomingReminders));

  const stats = {
    needsReply: activeSnapshots.filter((entry) =>
      ['needs-reply', 'drafting'].includes(entry.snapshot.replyState),
    ).length,
    dueReminders: activeSnapshots.filter(
      (entry) => entry.snapshot.reminderStatus === 'due',
    ).length,
    drafts: activeSnapshots.filter((entry) => entry.snapshot.hasDraft).length,
    openTasks: activeSnapshots.reduce(
      (sum, entry) => sum + entry.snapshot.checklist.open,
      0,
    ),
  };

  return {
    stats,
    focusContacts,
    upcomingReminders,
    totalContacts: (contacts || []).length,
    snoozedContacts: actionSnapshots.filter((entry) => entry.snapshot.isSnoozed)
      .length,
  };
}

const flattenPreview = (text) =>
  String(text || '')
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' ');

const bracketed = (text, label) =>
  text.startsWith(`[ ${label}`) && text.endsWith(' ]')
    ? text.slice(label.length + 2, -2).trim()
    : null;

/**
 * Rewrites the server's bracketed preview labels, such as "[ Image ] caption",
 * the way WhatsApp writes them: an icon and a word, on one line.
 */
export function tidyServerPreview(preview) {
  let rest = flattenPreview(preview);
  let prefix = '';
  if (rest.startsWith('You: ')) {
    prefix = 'You: ';
    rest = rest.slice(5);
  }
  const after = (label) =>
    rest.startsWith(label) ? rest.slice(label.length).trim() : null;
  const exact = {
    '[ Voice Note ]': '🎤 Voice message',
    '[ Audio ]': '🎵 Audio',
    '[ Sticker ]': 'Sticker',
    '[ Location ]': '📍 Location',
    '[ Message deleted ]': '🚫 This message was deleted',
    '[ Message ]': 'Message',
  };
  let mapped = rest;
  const image = after('[ Image ]');
  const video = after('[ Video ]');
  const documentName = bracketed(rest, 'Document: ');
  const contactName = bracketed(rest, 'Contact: ');
  const question = bracketed(rest, 'Poll: ');
  if (image !== null) mapped = image ? `📷 ${image}` : '📷 Photo';
  else if (video !== null) mapped = video ? `🎥 ${video}` : '🎥 Video';
  else if (Object.hasOwn(exact, rest)) mapped = exact[rest];
  else if (documentName !== null) mapped = `📄 ${documentName || 'Document'}`;
  else if (contactName !== null) mapped = `👤 ${contactName || 'Contact'}`;
  else if (question !== null) mapped = `📊 ${question || 'Poll'}`;
  return prefix + mapped;
}

/**
 * The chat list line for one message: media as an icon and a word, text on one
 * line. The caller adds "You: " or the group sender's first name.
 */
export function describeMessageForPreview(content = {}, text = '') {
  const caption = flattenPreview(text);
  switch (content.type) {
    case 'text':
      return caption;
    case 'image':
      return caption ? `📷 ${caption}` : '📷 Photo';
    case 'video':
      return caption ? `🎥 ${caption}` : '🎥 Video';
    case 'audio':
      return content.isVoiceNote || content.is_voice_note
        ? '🎤 Voice message'
        : '🎵 Audio';
    case 'document':
      return `📄 ${content.fileName || content.file_name || 'Document'}`;
    case 'sticker':
      return 'Sticker';
    case 'location':
      return `📍 ${content.name || 'Location'}`;
    case 'contact':
      return `👤 ${content.name || 'Contact'}`;
    case 'revoked':
      return '🚫 This message was deleted';
    case 'poll':
      return `📊 ${content.question || 'Poll'}`;
    default:
      return caption || 'Message';
  }
}
