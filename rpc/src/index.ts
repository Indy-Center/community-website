/**
 * The contract of the site's `CommunityRpc` entrypoint: what another Worker
 * bound to it gets back. Types only.
 *
 * The one source of the entrypoint's types in `src/worker.ts` (as `$rpc`), and
 * the file callers install as `@indy-center/community-website` or copy.
 * Adding a method is made here in place; anything that would break a caller
 * (renaming, removing or retyping a method) goes into a new entrypoint class,
 * `CommunityRpcV2`, beside the old one, so no caller breaks mid-deploy.
 */

/** What a caller's `CommunityRpc` binding can call. */
export interface CommunityRpc extends Rpc.WorkerEntrypointBranded {
	/**
	 * The bio a member wrote on their profile, by VATSIM CID, trimmed. Null for a
	 * CID with no site account, no bio, or a bio of only spaces. Read fresh on
	 * each call, so an edit or a cleared bio shows on the next. Read-only.
	 */
	getBio(cid: string): Promise<string | null>;
}

/**
 * The binding's type in a caller's `Env`: `COMMUNITY: CommunityBinding`, for
 * `{ "binding": "COMMUNITY", "service": "community-website", "entrypoint": "CommunityRpc" }`.
 */
export type CommunityBinding = Service<CommunityRpc>;
