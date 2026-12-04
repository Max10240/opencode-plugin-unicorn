# Agent reply references in recall and Important memories

## Decisions

- **A turn-level ID, not an assistant-message ID.** A user turn owns every assistant fragment until the next
  user message. `U<user-seq>` identifies the user turn; `A<user-seq>` identifies its complete agent reply.
  This is compact, matches the existing turn grouping, and avoids one ID per fragment/tool round.
- **Database seq is the ID source.** `session_message.seq` is stable for the lifetime of a row. No hash,
  no order counter, no extra storage. Revert deletes rows, so deleted IDs return `null`. Fork copies rows
  with the same seq, so copied turns keep the same ID in the child.
- **User text is authoritative and stays verbatim.** The recall block renders the full user message up to
  `maxUserChars` (default 16,000). Agent text and tool lists are replaced by `AGENT: A<seq>`.
- **Agent content is loaded lazily.** `read_agent_reply_for_recall_message_only (recall) / read_agent_reply_for_important_memory_only (Important memories)` reads one turn
  with bounded queries and returns assistant text plus tool-call summaries. Raw tool output is not returned.
- **Truncated or omitted user text is loaded lazily.** `read_user_message_for_recall_message_only` (recall) or
  `read_user_message_for_important_memory_only` (Important memories) reads the full user text and image IDs by `U<seq>`.
- **Tool names are intentionally explicit.** The names say which instruction owns the ID and that the tool is
  limited to the current session. They are expected to be ugly but hard to misuse.
- **Size drives injection, not a 50-turn cap.** `maxChars` (default 50,000) is the real budget.
  `maxInjectTurns` (default 500) is only a safety cap; more than 100 user turns are allowed when they fit.
  `injectLimit` is kept for old configs but no longer limits injection.
- **Agent mode is configurable.** `agentMode: "reference"` (default), `"digest"` (short assistant digest),
  or `"full"` (legacy). Recall and Important memories use the same ID design, with per-instruction tool names.
- **Per-instruction tool names.** Recall and Important memories use the same U/A IDs but different explicit tool
  names. Each plugin owns its tools, so enabling both never creates duplicate registrations and the model can tell
  which instruction an ID came from.

## Lifecycle

| Event | Recall | Important memories |
| --- | --- | --- |
| New compaction | Rewrites the block using only turns before `keepID`; IDs unchanged | Nothing to do; curated turns keep their IDs |
| Multiple compactions | Each block uses the newest boundary; old IDs remain valid in the DB | Instruction survives; IDs remain valid |
| Revert deletes a turn | Recall instruction is cleared/rebuilt; deleted `A`/`U` IDs return `null` | Entries are pruned to surviving user seqs; the instruction is rebuilt/removed |
| Fork | Child gets no inherited instruction; its first primary request rebuilds from the child's DB. Copied rows keep their seq, so IDs match the child's copy | Child state and instruction are removed; parent memory is not inherited |
| Session deleted | Instruction, status, and temp images are removed | State and instruction are removed |

## Query shape

The detail tools never read the whole transcript. For `A<seq>`:

1. Find the user row at `seq` (`session_id`, `seq`, `type = 'user'`).
2. Find the next user seq (`ORDER BY seq LIMIT 1`).
3. Read messages in `(seq, nextUserSeq)` and their parts by `message_id IN (...)`.

`session_message(session_id, seq)` and `session_part(message_id, ordinal)` indexes keep this bounded to one
turn. The SQL equivalent is:

```sql
SELECT m.id, m.seq, m.type, m.data, m.time_created,
       p.ordinal, p.type AS part_type, p.call_id, p.data AS part_data
FROM session_message m
LEFT JOIN session_part p ON p.message_id = m.id
WHERE m.session_id = :sessionID
  AND m.seq > :userSeq
  AND m.seq < :nextUserSeq
ORDER BY m.seq, p.ordinal;
```

The tools are preferred over putting SQL in the injected block: they validate the session, parse the stored
JSON/parts consistently, cap output, and avoid exposing DB paths/schema on every request.

## Budget policy

- User text is the priority. Agent references are tiny.
- `maxUserChars` caps one message; a truncation note points at `read_user_message_for_recall_message_only (recall) / read_user_message_for_important_memory_only (Important memories)`.
- The renderer fills `maxChars` newest-first. `maxInjectTurns` is a safety cap, not a product limit.
- Omitted older turns remain in the DB. The user-message tool reads a known `U` ID; `recall_last_messages`
  pages the summarized prefix; it is exposed by default so omitted user turns remain reachable.

## Tool names

- Recall: `read_agent_reply_for_recall_message_only`, `read_user_message_for_recall_message_only`,
  `recover_image_for_recall_message_only`.
- Important memories: `read_agent_reply_for_important_memory_only`, `read_user_message_for_important_memory_only`,
  `recover_image_for_important_memory_only`.

All tools are current-session-only and accept only IDs shown in the current recall or Important memories
instruction. The old generic `recover_image_from_message_by_id` name is removed.
