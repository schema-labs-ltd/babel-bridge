package main

import (
	"context"
	"encoding/json"
	"slices"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

func TestLinkedChatReadsCarryTheWhatsAppMessageBoundary(t *testing.T) {
	client := &Client{}
	msg := &waSyncAction.SyncActionMessage{Key: &waCommon.MessageKey{ID: new("last")}}
	event := &events.MarkChatAsRead{
		JID: types.JID{User: "1234", Device: 7, Server: types.DefaultUserServer},
		Action: &waSyncAction.MarkChatAsReadAction{Read: new(true), MessageRange: &waSyncAction.SyncActionMessageRange{
			LastMessageTimestamp: new(int64(1767225600)),
			Messages:             []*waSyncAction.SyncActionMessage{msg, nil, {}, msg},
		}},
	}
	got := client.chatReadEvent(event)
	if got == nil || got.ChatID != "1234@s.whatsapp.net" || (got.LastMessageTimestamp == nil || *got.LastMessageTimestamp != 1767225600) || !slices.Equal(got.MessageIDs, []string{"last"}) {
		t.Fatal("lost a chat read boundary")
	}
	event.Action.MessageRange.LastMessageTimestamp = nil
	if got = client.chatReadEvent(event); got == nil || len(got.MessageIDs) != 1 || got.LastMessageTimestamp != nil {
		t.Fatal("an ID without a time should still identify the read message")
	}
	event.Action.MessageRange.LastMessageTimestamp = new(int64(0))
	wire, err := json.Marshal(client.chatReadEvent(event))
	var decoded MarkAsReadEvent
	if err != nil || json.Unmarshal(wire, &decoded) != nil || decoded.LastMessageTimestamp == nil || *decoded.LastMessageTimestamp != 0 {
		t.Fatal("an explicit bad clock must not become a keys-only marker")
	}
	event.Action.MessageRange.Messages = nil
	if client.chatReadEvent(event) != nil {
		t.Fatal("an empty range must not clear a chat")
	}
	event.Action.MessageRange.LastMessageTimestamp = new(int64(1767225600))
	if got = client.chatReadEvent(event); got == nil || (got.LastMessageTimestamp == nil || *got.LastMessageTimestamp != 1767225600) || len(got.MessageIDs) != 0 {
		t.Fatal("lost the clock-only range")
	}
}

func TestLinkedChatReadsIgnoreUnreadActionsAndKeepLegacyBadges(t *testing.T) {
	client := &Client{}
	event := &events.MarkChatAsRead{JID: types.NewJID("family", types.GroupServer)}
	if client.chatReadEvent(event) != nil {
		t.Fatal("an absent action must not mark anything read")
	}
	event.Action = &waSyncAction.MarkChatAsReadAction{Read: new(false)}
	if client.chatReadEvent(event) != nil {
		t.Fatal("mark unread must not be interpreted as read")
	}
	event.Action.Read = new(true)
	got := client.chatReadEvent(event)
	if got == nil || got.ChatID != event.JID.String() || got.LastMessageTimestamp != nil || len(got.MessageIDs) != 0 {
		t.Fatal("legacy badge event changed")
	}
}

type readTestMapping struct {
	store.LIDStore
	phone, lid types.JID
}

func (m readTestMapping) GetPNForLID(context.Context, types.JID) (types.JID, error) {
	return m.phone, nil
}
func (m readTestMapping) GetLIDForPN(context.Context, types.JID) (types.JID, error) {
	return m.lid, nil
}

func TestLinkedChatReadsCarryOneKnownAddressPair(t *testing.T) {
	phone := types.NewJID("1234", types.DefaultUserServer)
	lid := types.NewJID("5678", types.HiddenUserServer)
	client := &Client{ctx: t.Context(), client: &whatsmeow.Client{Store: &store.Device{LIDs: readTestMapping{phone: phone, lid: lid}}}}
	for jid, alternate := range map[types.JID]string{phone: lid.String(), lid: phone.String(), types.NewJID("family", types.GroupServer): ""} {
		event := &events.MarkChatAsRead{JID: jid, Action: &waSyncAction.MarkChatAsReadAction{Read: new(true), MessageRange: &waSyncAction.SyncActionMessageRange{LastMessageTimestamp: new(int64(1767225600))}}}
		got := client.chatReadEvent(event)
		if got == nil || got.ChatID != jid.String() || got.AlternateChatID != alternate {
			t.Fatal("missing or unexpected chat mapping")
		}
		event.Action.MessageRange = nil
		if got = client.chatReadEvent(event); got == nil || got.AlternateChatID != "" {
			t.Fatal("a legacy read must not affect another address")
		}
	}
}
