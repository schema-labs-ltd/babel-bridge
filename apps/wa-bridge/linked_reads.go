package main

import (
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// A linked device can mark a chat read before this client receives newer
// messages. The marker describes the range on that device at the time.
func (c *Client) chatReadEvent(mark *events.MarkChatAsRead) *MarkAsReadEvent {
	if mark == nil || !mark.Action.GetRead() || mark.JID.IsEmpty() {
		return nil
	}
	chat := normalizeAddress(mark.JID, types.JID{})
	event := NewMarkAsReadEvent(chat.String())
	span := mark.Action.GetMessageRange()
	if span == nil {
		// No proof about individual messages. Preserve the legacy local
		// badge-only event without extending it to other addresses.
		return &event
	}
	event.LastMessageTimestamp = span.LastMessageTimestamp
	seen := make(map[string]bool)
	for _, msg := range span.GetMessages() {
		id := msg.GetKey().GetID()
		if id != "" && !seen[id] {
			seen[id] = true
			event.MessageIDs = append(event.MessageIDs, id)
		}
	}
	if span.GetLastMessageTimestamp() <= 0 && len(event.MessageIDs) == 0 {
		// An explicitly empty range must not turn into a chat-wide reset.
		return nil
	}
	// Resolve the range once for both addresses. The last named message
	// can be under a phone number while earlier history is under its LID.
	alternate := c.phoneAddress(chat)
	if chat.Server == types.DefaultUserServer {
		alternate = c.hiddenAddress(chat)
	}
	if alternate != chat {
		event.AlternateChatID = alternate.String()
	}
	return &event
}
