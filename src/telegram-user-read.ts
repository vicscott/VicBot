import { isTelegramUserSource, userSourceRecord } from "./telegram-source";
import { readUserSelectedDialog, userAccountView } from "./telegram-user-client";

/**
 * Reading a source through the person's own Telegram account.
 *
 * The default path is the real official MTProto client in `telegram-user-client.ts`: a dedicated
 * session authorised by scanning a QR with the official Telegram app, stored sealed on this host.
 * There is no `tdata` reader, no session import and no phone/code/password request in a chat. The
 * tests may provide a fake read function; production never requires one.
 */

export interface UserSourceRead {
  sourceId: string;
  handle: string;
  title: string;
  /** The selected dialog id on this account. */
  peerId: string;
  posts: { postId: string; text: string; publishedAt: number | null }[];
}

export interface UserReadDeps {
  /** Offline tests only. Production uses readUserSelectedDialog from the official client module. */
  read?: (peerId: string) => Promise<{ title: string; posts: { postId: string; text: string; publishedAt: number | null }[] }>;
}

export const USER_READ_DEPENDENCY =
  "Connect your own Telegram account in this plugin: save the api_id/api_hash from my.telegram.org, scan the QR with the official Telegram app, and select a channel or group. No existing login data or session file is read.";

/**
 * Read one stored, explicitly selected user source. The source must have been selected from the
 * account's dialog list; a source added without a peer id cannot be read.
 */
export async function readAuthorizedUserSource(sourceId: string, deps: UserReadDeps = {}): Promise<UserSourceRead> {
  if (!isTelegramUserSource(sourceId)) {
    throw new Error("this source is not an authorised user-account source; select it from your account first");
  }
  const record = userSourceRecord(sourceId);
  if (!record) throw new Error("this source is not selected for reading through your account, or its consent is missing");
  if (!record.peerId) throw new Error(USER_READ_DEPENDENCY);
  if (!deps.read && !userAccountView().authorized) throw new Error(USER_READ_DEPENDENCY);
  const result = deps.read ? await deps.read(record.peerId) : await readUserSelectedDialog(record.peerId, 80);
  const posts = (result.posts ?? [])
    .filter((post) => typeof post?.postId === "string" && post.postId && typeof post.text === "string")
    .map((post) => ({
      postId: post.postId,
      text: post.text.slice(0, 20_000),
      publishedAt: typeof post.publishedAt === "number" && Number.isFinite(post.publishedAt) ? post.publishedAt : null,
    }))
    .slice(0, 200);
  return { sourceId, handle: record.handle, peerId: record.peerId, title: result.title?.slice(0, 200) ?? "", posts };
}

export function userReadAvailability(): { available: boolean; dependency: string | null; client: string } {
  return {
    available: true,
    dependency: userAccountView().authorized ? null : USER_READ_DEPENDENCY,
    client: "Official Telegram MTProto API, new QR-authorized session",
  };
}
