export const toolDescriptions = {
  image_gen: "Generate or edit one image and save it to a file without overwriting existing files.",
  show_img_to_user:
    "Display server-side images to the user in the TUI. Images never enter model context, so you cannot see them; use read to inspect an image.",
  send_message_across_sessions:
    "Send a user message to another online OpenCode session. Use only for cross-session messaging; never between a main agent and its subagents. When a message ends with a reply request, reply with this tool instead of your normal output.",
  encrypt_sensitive:
    "Encrypt a single file under $TMPDIR with the configured public key only when the user explicitly requests it.",
  decrypt_sensitive:
    "Decrypt a single ocsec1 file under $TMPDIR into a new file with the configured private key only when the user explicitly requests it. Never output plaintext or key material; always write the result to out and report only its path. Keep out under $TMPDIR.",
  sensitive_key_info: "Show the configured public key and fingerprint without exposing private key material.",
  list_online_sessions: "List other online OpenCode sessions across working directories.",
  register_sensitive_file:
    "Register a file for local redaction. The file is parsed locally; values are never returned.",
  request_sensitive_unprotect:
    "Request user approval to unprotect a file. Protection is removed only after the user approves in the TUI.",
}
