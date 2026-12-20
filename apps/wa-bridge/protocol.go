// Package main provides JSON protocol types for communication with the Rust CLI.
package main

import (
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// Event types sent to Rust CLI (via stdout)

// QREvent is sent when a QR code needs to be displayed for pairing
type QREvent struct {
	Type string `json:"type"`
	Data string `json:"data"`
}

// ConnectedEvent is sent when successfully connected to WhatsApp
type ConnectedEvent struct {
	Type     string `json:"type"`
	Phone    string `json:"phone"`
	Name     string `json:"name"`
	Platform string `json:"platform,omitempty"`
}

// ConnectionStateEvent is sent when connection state changes
type ConnectionStateEvent struct {
	Type  string `json:"type"`
	State string `json:"state"`
}

// MessageEvent is sent when a message is received
type MessageEvent struct {
	Type    string  `json:"type"`
	Message Message `json:"message,omitempty"`
	// Flatten message fields for simpler parsing
	ID          string         `json:"id"`
	Timestamp   int64          `json:"timestamp"`
	From        Contact        `json:"from"`
	Chat        Chat           `json:"chat"`
	Content     MessageContent `json:"content"`
	IsFromMe    bool           `json:"is_from_me"`
	IsForwarded bool           `json:"is_forwarded"`
	PushName    string         `json:"push_name,omitempty"`
}

// ErrorEvent is sent when an error occurs
type ErrorEvent struct {
	Type    string `json:"type"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// LogEvent is sent for informational logging
type LogEvent struct {
	Type    string `json:"type"`
	Level   string `json:"level"`
	Message string `json:"message"`
}

// LoggedOutEvent is sent when the session is logged out
type LoggedOutEvent struct {
	Type   string `json:"type"`
	Reason string `json:"reason"`
}

// Message represents a WhatsApp message with full metadata
type Message struct {
	ID           string         `json:"id"`
	Timestamp    int64          `json:"timestamp"`
	From         Contact        `json:"from"`
	Chat         Chat           `json:"chat"`
	Content      MessageContent `json:"content"`
	ReplyContext *ReplyContext  `json:"reply_context,omitempty"`
	IsFromMe     bool           `json:"is_from_me"`
	IsForwarded  bool           `json:"is_forwarded"`
	IsHistory    bool           `json:"is_history,omitempty"` // True for history sync messages (no translation)
	PushName     string         `json:"push_name,omitempty"`
	UnreadCount  *uint32        `json:"unread_count,omitempty"` // Unread count from WhatsApp (history sync only)
}

// ReplyContext is WhatsApp's embedded quote; the original need not be in history.
type ReplyContext struct {
	MessageID  string `json:"messageId"`
	SenderName string `json:"senderName"`
	Text       string `json:"text"`
}

// Contact represents a WhatsApp contact
type Contact struct {
	JID   string `json:"jid"`
	Phone string `json:"phone"`
	Name  string `json:"name,omitempty"`
}

// Chat represents a chat (private, group, broadcast, or status)
type Chat struct {
	Type             string `json:"type"` // "private", "group", "broadcast", "status"
	JID              string `json:"jid"`
	Name             string `json:"name,omitempty"`
	ParticipantCount *int   `json:"participant_count,omitempty"`
}

// MessageContent represents the content of a message
type MessageContent struct {
	Type              string    `json:"type"`
	Body              string    `json:"body,omitempty"`
	Caption           string    `json:"caption,omitempty"`
	MimeType          string    `json:"mime_type,omitempty"`
	FileName          string    `json:"file_name,omitempty"`
	FileSize          uint64    `json:"file_size,omitempty"`
	FileHash          string    `json:"file_hash,omitempty"`
	Width             uint32    `json:"width,omitempty"`      // Pixel width, so clients can reserve space before media loads
	Height            uint32    `json:"height,omitempty"`     // Pixel height, so clients can reserve space before media loads
	MediaData         string    `json:"media_data,omitempty"` // Base64 encoded media data
	DurationSeconds   *uint32   `json:"duration_seconds,omitempty"`
	IsVoiceNote       bool      `json:"is_voice_note,omitempty"`
	IsAnimated        bool      `json:"is_animated,omitempty"`
	Latitude          *float64  `json:"latitude,omitempty"`
	Longitude         *float64  `json:"longitude,omitempty"`
	LocationName      string    `json:"name,omitempty"`
	Address           string    `json:"address,omitempty"`
	DisplayName       string    `json:"display_name,omitempty"`
	VCard             string    `json:"vcard,omitempty"`
	Emoji             string    `json:"emoji,omitempty"`
	TargetMessageID   string    `json:"target_message_id,omitempty"`
	Question          string    `json:"question,omitempty"`
	Options           []string  `json:"options,omitempty"`
	RawType           string    `json:"raw_type,omitempty"`
	Mentions          []Mention `json:"mentions,omitempty"`
	AlbumID           string    `json:"album_id,omitempty"`
	AlbumIndex        *int32    `json:"album_index,omitempty"`
	SenderTimestampMS int64     `json:"sender_timestamp_ms,omitempty"`
}

// Mention identifies a WhatsApp user referenced by an @ token in message text.
// JID preserves WhatsApp's canonical identity while Phone and Name provide
// progressively friendlier display fallbacks for clients.
type Mention struct {
	JID   string `json:"jid"`
	Phone string `json:"phone,omitempty"`
	Name  string `json:"name,omitempty"`
}

// SendResultEvent is sent after attempting to send a message
type SendResultEvent struct {
	Type       string   `json:"type"`
	RequestID  int      `json:"request_id"`
	Success    bool     `json:"success"`
	MessageID  string   `json:"message_id,omitempty"`
	Timestamp  int64    `json:"timestamp,omitempty"`
	MessageIDs []string `json:"message_ids,omitempty"`
	Timestamps []int64  `json:"timestamps,omitempty"`
	Error      string   `json:"error,omitempty"`
}

type SendProgressEvent struct {
	Type       string `json:"type"`
	RequestID  int    `json:"request_id"`
	ProgressID string `json:"progress_id"`
	Stage      string `json:"stage"`
	Completed  int    `json:"completed"`
	Total      int    `json:"total"`
}

type ImagePayload struct {
	MediaData string `json:"media_data"`
	MimeType  string `json:"mime_type"`
}

// ProfilePictureEvent is sent with profile picture data
type ProfilePictureEvent struct {
	Type      string `json:"type"`
	RequestID int    `json:"request_id"`
	JID       string `json:"jid"`
	URL       string `json:"url,omitempty"`
	ID        string `json:"id,omitempty"`
	Error     string `json:"error,omitempty"`
}

// ChatPresenceEvent is sent when someone starts/stops typing
type ChatPresenceEvent struct {
	Type   string `json:"type"`
	ChatID string `json:"chat_id"` // The chat JID
	UserID string `json:"user_id"` // Who is typing (for groups)
	State  string `json:"state"`   // "typing", "paused", or "recording"
}

type ReadReceiptResultEvent struct {
	Type      string `json:"type"`
	MessageID string `json:"message_id"`
	Success   bool   `json:"success"`
	Error     string `json:"error,omitempty"`
}

// ReceiptEvent reports delivery/read progress for outgoing messages.
type ReceiptEvent struct {
	Type       string            `json:"type"`
	MessageIDs []types.MessageID `json:"message_ids"`
	Status     string            `json:"status"`
}

// Command types received from Rust CLI (via stdin)

// Command represents a command from the Rust CLI
type Command struct {
	Type       string `json:"type"`
	RequestID  int    `json:"request_id,omitempty"`
	ProgressID string `json:"progress_id,omitempty"`
	To         string `json:"to,omitempty"`
	Text       string `json:"text,omitempty"`
	// For send_image command
	MediaData       string         `json:"media_data,omitempty"` // Base64 encoded image
	MediaKind       string         `json:"media_kind,omitempty"`
	FileName        string         `json:"file_name,omitempty"`
	MimeType        string         `json:"mime_type,omitempty"`
	Caption         string         `json:"caption,omitempty"`
	DurationSeconds uint32         `json:"duration_seconds,omitempty"`
	Images          []ImagePayload `json:"images,omitempty"`
	// For send_reaction command
	MessageID string `json:"message_id,omitempty"` // Target message ID to react to
	Emoji     string `json:"emoji,omitempty"`      // Reaction emoji (empty to remove)
	SenderJID string `json:"sender_jid,omitempty"` // Sender of the target message
	Timestamp int64  `json:"timestamp,omitempty"`  // Time the user viewed the message (unix seconds)
	// For reply context (used by send and send_image)
	ReplyTo       string `json:"reply_to,omitempty"`        // Message ID to reply to
	ReplyToSender string `json:"reply_to_sender,omitempty"` // JID of the sender of the replied message
	ReplyToText   string `json:"reply_to_text,omitempty"`   // Text preview of the replied message (optional)
	// For set_presence: whether an app is open, so WhatsApp sends typing indicators
	Available bool `json:"available,omitempty"`
}

// Helper functions to create events

func NewQREvent(data string) QREvent {
	return QREvent{Type: "qr", Data: data}
}

func NewConnectedEvent(phone, name, platform string) ConnectedEvent {
	return ConnectedEvent{
		Type:     "connected",
		Phone:    phone,
		Name:     name,
		Platform: platform,
	}
}

func NewConnectionStateEvent(state string) ConnectionStateEvent {
	return ConnectionStateEvent{Type: "connection_state", State: state}
}

func NewMessageEvent(msg Message) map[string]interface{} {
	event := map[string]interface{}{
		"type":         "message",
		"id":           msg.ID,
		"timestamp":    msg.Timestamp,
		"from":         msg.From,
		"chat":         msg.Chat,
		"content":      msg.Content,
		"is_from_me":   msg.IsFromMe,
		"is_forwarded": msg.IsForwarded,
		"is_history":   msg.IsHistory,
		"push_name":    msg.PushName,
	}
	if msg.UnreadCount != nil {
		event["unread_count"] = *msg.UnreadCount
	}
	if msg.ReplyContext != nil {
		event["reply_context"] = msg.ReplyContext
	}
	return event
}

func NewErrorEvent(code, message string) ErrorEvent {
	return ErrorEvent{Type: "error", Code: code, Message: message}
}

func NewLogEvent(level, message string) LogEvent {
	return LogEvent{Type: "log", Level: level, Message: redactLog(message)}
}

func chatPresenceLog(state, media string) string {
	if media == "" {
		return fmt.Sprintf("ChatPresence: state=%s", state)
	}
	return fmt.Sprintf("ChatPresence: state=%s media=%s", state, media)
}

func NewLoggedOutEvent(reason string) LoggedOutEvent {
	return LoggedOutEvent{Type: "logged_out", Reason: reason}
}

func NewSendResultEvent(requestID int, success bool, messageID string, timestamp int64, errMsg string) SendResultEvent {
	return SendResultEvent{
		Type:      "send_result",
		RequestID: requestID,
		Success:   success,
		MessageID: messageID,
		Timestamp: timestamp,
		Error:     errMsg,
	}
}

func NewSendProgressEvent(requestID int, progressID, stage string, completed, total int) SendProgressEvent {
	return SendProgressEvent{Type: "send_progress", RequestID: requestID, ProgressID: progressID, Stage: stage, Completed: completed, Total: total}
}

func NewAlbumSendResultEvent(requestID int, messageID string, timestamp int64, messageIDs []string, timestamps []int64) SendResultEvent {
	return SendResultEvent{
		Type:       "send_result",
		RequestID:  requestID,
		Success:    true,
		MessageID:  messageID,
		Timestamp:  timestamp,
		MessageIDs: messageIDs,
		Timestamps: timestamps,
	}
}

func NewProfilePictureEvent(requestID int, jid, url, id, errMsg string) ProfilePictureEvent {
	return ProfilePictureEvent{
		Type:      "profile_picture",
		RequestID: requestID,
		JID:       jid,
		URL:       url,
		ID:        id,
		Error:     errMsg,
	}
}

func NewChatPresenceEvent(chatID, userID, state string) ChatPresenceEvent {
	return ChatPresenceEvent{
		Type:   "chat_presence",
		ChatID: chatID,
		UserID: userID,
		State:  state,
	}
}

func NewReceiptEvent(messageIDs []types.MessageID, receiptType types.ReceiptType) ReceiptEvent {
	status := "delivered"
	if receiptType == types.ReceiptTypeRead || receiptType == types.ReceiptTypePlayed {
		status = "read"
	}
	return ReceiptEvent{Type: "receipt", MessageIDs: messageIDs, Status: status}
}

// MessagesReadEvent reports incoming messages the user read on another of
// their own devices (a read receipt sent by their own account).
type MessagesReadEvent struct {
	Type       string            `json:"type"`
	ChatID     string            `json:"chat_id"`
	MessageIDs []types.MessageID `json:"message_ids"`
}

// NewMessagesReadEvent turns a receipt from the user's own account into a
// messages_read event. Receipts from other people, which report progress on
// messages the user sent, return false.
func NewMessagesReadEvent(receipt *events.Receipt) (MessagesReadEvent, bool) {
	if !receipt.IsFromMe || len(receipt.MessageIDs) == 0 {
		return MessagesReadEvent{}, false
	}
	switch receipt.Type {
	case types.ReceiptTypeRead, types.ReceiptTypeReadSelf, types.ReceiptTypePlayed, types.ReceiptTypePlayedSelf:
	default:
		return MessagesReadEvent{}, false
	}
	chat := normalizePrivateChatJID(types.MessageInfo{MessageSource: receipt.MessageSource})
	return MessagesReadEvent{Type: "messages_read", ChatID: chat.String(), MessageIDs: receipt.MessageIDs}, true
}

// MarkAsReadEvent is sent when a chat is marked as read from another device
type MarkAsReadEvent struct {
	Type   string `json:"type"`
	ChatID string `json:"chat_id"`
	// Unix seconds, like Message.Timestamp. A key can disambiguate a
	// message when more than one arrived during the last second.
	AlternateChatID      string            `json:"alternate_chat_id,omitempty"`
	LastMessageTimestamp *int64            `json:"last_message_timestamp,omitempty"`
	MessageIDs           []types.MessageID `json:"message_ids,omitempty"`
}

func NewMarkAsReadEvent(chatID string) MarkAsReadEvent {
	return MarkAsReadEvent{
		Type:   "mark_as_read",
		ChatID: chatID,
	}
}

// SendEvent marshals an event to JSON and prints it to stdout
var sendEventMu sync.Mutex

func SendEvent(event interface{}) {
	sendEventMu.Lock()
	defer sendEventMu.Unlock()

	data, err := json.Marshal(event)
	if err != nil {
		// If we can't marshal, send an error event the hard way
		errJSON := `{"type":"error","code":"marshal_error","message":"failed to marshal event"}`
		fmt.Println(errJSON)
		return
	}
	fmt.Println(string(data))
}

// Helper to get current timestamp
func Now() int64 {
	return time.Now().Unix()
}
