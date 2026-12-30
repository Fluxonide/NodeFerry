/**
 * Escape HTML special characters.
 * @param {string} s
 * @returns {string}
 */
export function escapeHtml(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Extract the Telegram message ID from Updates / UpdateShortSentMessage.
 * @param {any} updates
 * @returns {number}
 */
export function extractSentMessageId(updates) {
  if (!updates) return 0;
  if (typeof updates.id === "number") return updates.id;
  if (Array.isArray(updates.updates)) {
    for (const u of updates.updates) {
      if (typeof u.id === "number" && u.className === "UpdateMessageID") return u.id;
      if (u.message?.id) return u.message.id;
    }
  }
  return 0;
}
