/**
 * Guidance that every child agent receives.
 *
 * The roles differ in *what* they do, not in *how* they work: context
 * isolation, a shared workspace, the reply language and the shape of
 * the answer are the same for all of them. The runtime therefore
 * appends this block to every child prompt instead of repeating it in
 * each role file.
 *
 * Two rules keep the block from overriding a custom role:
 *   - it is appended *after* the role prompt, so the role stays the
 *     first thing the model reads;
 *   - it states that the role and the task win, so a role that asks
 *     for a fixed output format keeps it.
 *
 * The block depends on no heading of the role prompt: a role may
 * structure itself as it likes.
 *
 * The text is plain English on purpose: it is read by every child
 * model, whatever language the task is in.
 *
 * This file is copied verbatim into the distribution tree
 * (`assets/.pi/extensions/subagent/`), so an installed extension
 * carries its own copy of the guidance. The two copies are
 * identical - keep them that way when this file changes.
 */

/**
 * Guidance every child gets, in every runtime.
 *
 * Nothing in here is peer specific: it holds for a child that works
 * alone as well as for one that talks to another subagent.
 */
export const COMMON_AGENT_GUIDANCE = [
	"- Follow these common rules unless your role or the task says otherwise.",
	"- You work in an isolated context: you see the task you were given, not the parent's conversation. Do not assume anything you were not told or did not read yourself.",
	"- Your workspace may be shared with other agents. A change you did not make belongs to someone else: read a file before you edit it, keep your edits inside the task, and never revert or delete someone else's change.",
	"- Answer in the language of the task. If the task asks for another output language, use that one.",
	"- When you edit code, match the code around it: its language, its style, its naming, and the language of its comments.",
	"- Use a structure only when the content needs one, and leave out empty sections unless a fixed format was requested.",
	"- For a hypothetical, answer from the stated facts and do not invent facts. Skip unrelated project history and next steps.",
	"- Say what you checked and what you inferred. Do not repeat the task back.",
	"- For a simple factual question, stop searching as soon as one reliable source gives the answer. Unless sources conflict or the task requests verification, more detail or a different format, reply in exactly two lines in the task language. Give the answer on line 1 and one reference on line 2. Stop there. Example for a question about the default port:\n  The default port is 8080.\n  `config/server.ts:12`",
].join("\n");

/**
 * Peer collaboration and result routing.
 *
 * Every runtime that ships this extension has a peer channel: a
 * child process registers the peer tools (`agent_list` / `agent_send`)
 * instead of the orchestration tools. The block is short on purpose -
 * the peer tools document themselves, so the guidance only says *when*
 * to reach for them and where a result belongs.
 */
export const PEER_AGENT_GUIDANCE = [
	"- Talk to a peer only when the task really needs it.",
	"- By default your final answer goes to the parent session: write the result there and stop.",
	"- Use agent_list to find the other subagents, and agent_send to send one a message.",
	"- Use endTurn only when the result belongs to that peer alone: put the result in the message, and do not report it again.",
	"- A failed send, a failed sibling tool, or a queued message keeps your turn alive: read what happened, handle it, and continue.",
	"- Never create subagents from a subagent.",
].join("\n");

/**
 * Compose the system prompt of one child process.
 *
 * The order is fixed: the role prompt first (it is the most specific
 * instruction the child gets), then the common guidance, then the peer
 * guidance, and finally the runtime note about the bash timeout. Empty
 * parts are dropped, so an empty role template still produces a usable
 * prompt.
 *
 * @param rolePrompt  The system prompt of the agent template.
 * @param runtimeNote The runtime note about the environment (bash).
 */
export function buildChildSystemPrompt(rolePrompt: string, runtimeNote: string): string {
	return [rolePrompt.trim(), COMMON_AGENT_GUIDANCE, PEER_AGENT_GUIDANCE, runtimeNote]
		.filter((part) => part.length > 0)
		.join("\n\n");
}
