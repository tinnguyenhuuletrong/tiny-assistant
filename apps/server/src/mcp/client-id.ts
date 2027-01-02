/**
 * Who tiny is to a login server (OAuth). Servers differ in what they accept, so there are three ways:
 *
 * - `oauth.clientId` in tiny.yaml (with `clientSecret`): someone registered tiny at the server by hand.
 * - A metadata document (CIMD): the ID is the https address of a public file that says who tiny is and where logins
 *   return. The server reads that file itself. The file is `site/oauth/client.json`, or `mcp.clientMetadataUrl`.
 * - Dynamic registration (DCR): tiny registers itself at the server. pi-mcp does this when no client is stored.
 */
import {
	discoverOAuthServerInfo,
	type McpOAuthClientOptions,
	type OAuthChallenge,
	OAuthRegistrationError,
} from "@earendil-works/pi-mcp/oauth";

/** `auto`: the document where the server takes it, otherwise registration. */
export type ClientRegistration = "auto" | "cimd" | "dcr";

export type ClientChoice = { registration: ClientRegistration; documentUrl: string };

const fetchInTime = (input: string | URL | Request, init?: RequestInit) =>
	fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000) });

/** The address without its port when it is on this machine: there, login servers are to accept any port (RFC 8252). */
function withoutLocalPort(address: unknown): string | undefined {
	if (typeof address !== "string" || !URL.canParse(address)) return undefined;
	const url = new URL(address);
	if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) url.port = "";
	return url.href;
}

/**
 * The document must name itself and the address logins return to: login servers refuse it otherwise. `anyPort` trusts
 * the server to accept another port on this machine.
 */
async function checkDocument(url: string, redirectUrl: string, anyPort: boolean): Promise<void> {
	const response = await fetchInTime(url, { redirect: "error", headers: { accept: "application/json" } }).catch(
		(error) => {
			throw new Error(`cannot read ${url}: ${error instanceof Error ? error.message : error}`);
		},
	);
	if (!response.ok) throw new Error(`cannot read ${url}: HTTP ${response.status}`);
	const document = (await response.json().catch(() => null)) as { client_id?: unknown; redirect_uris?: unknown } | null;
	if (document?.client_id !== url) throw new Error(`"client_id" in ${url} is not its own address`);
	const listed: unknown[] = Array.isArray(document.redirect_uris) ? document.redirect_uris : [];
	const known = listed.includes(redirectUrl);
	if (!known && !(anyPort && listed.some((item) => withoutLocalPort(item) === withoutLocalPort(redirectUrl))))
		throw new Error(`"redirect_uris" in ${url} does not list ${redirectUrl}`);
}

const byHand = (redirectUrl: string) =>
	`Register tiny at the server by hand, with the return address ${redirectUrl}, and put the ID (and the secret, if any) under \`oauth\` in tiny.yaml: clientId, clientSecret.`;

/** Before a sign-in: store the metadata document as the client if it is to be used, and drop a client that is not. */
export async function chooseClient(
	{ serverUrl, settings, store }: McpOAuthClientOptions,
	{ registration, documentUrl }: ClientChoice,
	redirectUrl: string,
	challenge: OAuthChallenge | undefined,
): Promise<void> {
	if (settings.clientId) return;
	const state = await store.load();
	const stored = state?.clientInformation;
	const keep = registration === "auto" || (stored?.client_id === documentUrl) === (registration === "cimd");
	if (stored && keep && "redirect_uris" in stored && stored.redirect_uris.includes(redirectUrl)) return;

	const { authorizationServerMetadata: metadata } = await discoverOAuthServerInfo(serverUrl, {
		resourceMetadataUrl: challenge?.resourceMetadataUrl,
		authorizationServerMetadataUrl: settings.authServerMetadataUrl,
		fetch: fetchInTime as typeof fetch,
	});
	const canRegister = !metadata || metadata.registration_endpoint !== undefined;
	const takesDocument = metadata?.client_id_metadata_document_supported === true;
	let useDocument = registration === "cimd" || (registration === "auto" && takesDocument);
	if (useDocument) {
		if (!takesDocument)
			throw new Error("the server does not take metadata documents: remove `oauth.clientRegistration: cimd`");
		try {
			await checkDocument(documentUrl, redirectUrl, registration === "cimd" || !canRegister);
		} catch (error) {
			if (registration === "cimd" || !canRegister)
				throw new Error(
					`the server wants a metadata document, but tiny ${error instanceof Error ? error.message : error}. ${byHand(redirectUrl)}`,
					{ cause: error },
				);
			useDocument = false;
		}
	} else if (!canRegister) throw new Error(`the server does not let apps register themselves. ${byHand(redirectUrl)}`);

	// Tokens belong to the client they were given to.
	const {
		clientInformation: _client,
		tokens: _tokens,
		tokensExpireAt: _expiry,
		...rest
	} = state ??
	({
		serverUrl: String(new URL(serverUrl)),
	} as NonNullable<typeof state>);
	if (useDocument) {
		await store.save({
			...rest,
			clientInformation: {
				client_id: documentUrl,
				redirect_uris: [redirectUrl],
				token_endpoint_auth_method: "none",
			},
		});
	} else if (stored) await store.save(rest);
}

/** Why a sign-in could not start, with what to do about it. */
export function explainSignInError(error: unknown, redirectUrl: string): Error {
	if (error instanceof OAuthRegistrationError)
		return new Error(
			`the server refused to register tiny (HTTP ${error.status}: ${error.body.slice(0, 200)}). ${byHand(redirectUrl)}`,
		);
	return error instanceof Error ? error : new Error(String(error));
}
