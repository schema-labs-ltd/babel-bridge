// The conversation cache shrinks when the reader switches chats. Keep a
// bounded window of recent event IDs across those trims, with no message text.
const limit = 512;

function key(chat, id) {
  return JSON.stringify([chat, id]);
}

export function recordArrival(app, { contactId, id }) {
  const recent = (app.recentArrivals ??= new Map());
  const token = key(contactId, id);
  if (recent.has(token)) return;
  const entry = { contactId, token, viewed: false };
  recent.set(token, entry);
  if (recent.size > limit) recent.delete(recent.keys().next().value);
  return entry;
}

export function markArrivalsViewed(app, chat, ids) {
  if (!app.recentArrivals) return;
  if (!ids) {
    for (const entry of app.recentArrivals.values()) {
      if (entry.contactId === chat) entry.viewed = true;
    }
    return;
  }
  for (const id of ids) {
    const entry = app.recentArrivals.get(key(chat, id));
    if (entry) entry.viewed = true;
  }
}

export async function notifyArrival(app, message, entry) {
  if (!app.shouldNotifyForMessage(message)) return;
  const { contactId, id } = message;
  // A displayed notification may outlive its place in the replay window.
  const session = app.composerSession;
  const current = () =>
    !app.authExpired && !app.demoMode && app.composerSession === session;

  const sound = (await app.messageTones?.notificationSound(contactId)) ?? {
    silent: false,
    filename: null,
  };
  if (
    !current() ||
    entry.viewed ||
    app.recentArrivals?.get(entry.token) !== entry
  )
    return;
  // A replacement, edit or deletion can arrive during the settings request.
  const latest = app.messages.get(contactId)?.find((row) => row.id === id);
  if (!latest || !app.shouldNotifyForMessage(latest)) return;

  const title = app.getThreadDisplayName(latest);
  let body = app.getNotificationText(latest);
  const sender =
    latest.senderName ||
    latest.sender_name ||
    latest.senderPhone ||
    latest.sender_phone;
  if ((latest.chatType || latest.chat_type) === 'group' && sender)
    body = `${sender}: ${body}`;

  let notification;
  try {
    notification = new Notification(title, {
      body: body || 'New message',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: `chat:${contactId}`,
      renotify: false,
      silent: sound.silent,
    });
  } catch {
    // Some mobile browsers expose the API but only allow service worker alerts.
    return;
  }
  app.messageTones?.playNotification(sound.filename);
  notification.addEventListener('click', () => {
    notification.close();
    if (!current()) return;
    window.focus();
    if (contactId) app.selectContact(contactId);
  });
}
