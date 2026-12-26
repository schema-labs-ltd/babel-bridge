// Only anonymous GETs. No links, cookies, production response bodies or server
// error messages are forwarded to another request, the Actions log or an issue.
import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

function requireCheck(ok, message) {
  if (!ok) throw new Error(message);
}

export function productionOrigin(configured, deployed, terraform) {
  const fromAWS = terraform?.match(/^domain_name\s*=\s*"([^"]+)"/m)?.[1];
  const fallback =
    fromAWS && /^domain_dns_ready\s*=\s*true\b/m.test(terraform)
      ? "https://" + fromAWS
      : "";
  const address = configured || deployed || fallback;
  let url;
  try {
    url = new URL(address);
  } catch {}
  requireCheck(
    url?.protocol === "https:" &&
      [url.origin, url.origin + "/"].includes(address),
    "Expected an HTTPS production origin without credentials, paths or query parameters",
  );
  requireCheck(
    !deployed || [url.origin, url.origin + "/"].includes(deployed),
    "PRODUCTION_URL differs from the AWS deployment origin",
  );
  return url.origin;
}

export function publicFiles(directory) {
  const files = new Map();
  for (const entry of readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isDirectory()) continue;
    const file = resolve(entry.parentPath, entry.name);
    const path = "/" + relative(directory, file).replaceAll("\\", "/");
    // Never turn an unexpected filename into a request to an API or host.
    requireCheck(
      entry.isFile() &&
        /^\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.\w+$/.test(path) &&
        !/^\/(?:api|oauth|mcp)\//i.test(path),
      "Unexpected path in apps/web/public",
    );
    files.set(path, readFileSync(file));
  }
  requireCheck(
    files.has("/index.html") && files.has("/app.js"),
    "Missing index.html or app.js in apps/web/public",
  );
  files.set("/", files.get("/index.html"));
  return files;
}

// Match the MIME essence, ignoring parameters like charset. A proxy can
// change the type without changing a byte of the script or stylesheet.
// https://mimesniff.spec.whatwg.org/#javascript-mime-type
const javascript =
  /^(?:(?:application|text)\/(?:x-)?(?:ecma|java)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/;

function checkAssetType(path, headers) {
  let expected;
  if (path === "/" || /\.html$/i.test(path)) expected = "text/html";
  else if (/\.css$/i.test(path)) expected = "text/css";
  else if (/\.m?js$/i.test(path)) expected = "JavaScript";
  else return;
  const value = headers.get("content-type") ?? "";
  const type = value.split(";", 1)[0].trim().toLowerCase();
  // Fetch joins duplicate headers with a comma. Browsers can disagree
  // about the effective type. Ignore commas inside quoted parameters.
  const combined = value.replace(/"(?:[^"\\]|\\.)*"/g, "").includes(",");
  requireCheck(
    !combined &&
      (expected === "JavaScript" ? javascript.test(type) : type === expected),
    path + " expected a " + expected + " Content-Type",
  );
}

async function get(
  request,
  origin,
  path,
  { status = 200, bytes, timeout = 10000 } = {},
) {
  let response;
  try {
    response = await request(origin + path, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new Error(
      path + " failed, redirected or timed out (" + timeout + " ms)",
    );
  }
  try {
    requireCheck(
      response.status === status,
      path + " expected HTTP " + status + ", got " + response.status,
    );
    // Even if the server accidentally serves private data, never read it.
    if (status === 401) return;
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > (bytes?.length ?? 16384)) throw new Error();
        chunks.push(chunk);
      }
    } catch {
      throw new Error(
        path + " response exceeded its size or time limit or was interrupted",
      );
    }
    const body = Buffer.concat(chunks);
    if (bytes) {
      requireCheck(
        bytes.equals(body),
        path + " differs from the checked-out commit",
      );
      checkAssetType(path, response.headers);
      return;
    }
    requireCheck(
      /^application\/json(?:;|$)/i.test(
        response.headers.get("content-type") ?? "",
      ),
      path + " expected a JSON response",
    );
    try {
      return JSON.parse(body.toString("utf8"));
    } catch {
      throw new Error(path + " returned invalid JSON");
    }
  } finally {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
  }
}

function supports(value, ...items) {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) => typeof entry === "string" && entry.trim().length > 0,
    ) &&
    items.every((item) => value.includes(item))
  );
}

export async function checkProduction({
  origin,
  files,
  request = fetch,
  now = () => performance.now(),
}) {
  const start = now();
  const health = await get(request, origin, "/api/health", { timeout: 2000 });
  const elapsed = now() - start;
  requireCheck(elapsed < 2000, "/api/health took at least 2 seconds");
  requireCheck(
    health?.ok === true && health.service === "whatsapp-translator",
    "/api/health did not report a healthy Babel Bridge server",
  );
  await get(request, origin, "/api/status", { status: 401 });
  const auth = await get(
    request,
    origin,
    "/.well-known/oauth-authorization-server",
  );
  requireCheck(
    auth?.issuer === origin &&
      auth.authorization_endpoint === origin + "/oauth/authorize" &&
      auth.token_endpoint === origin + "/oauth/token" &&
      auth.registration_endpoint === origin + "/oauth/register" &&
      auth.revocation_endpoint === origin + "/oauth/revoke" &&
      auth.service_documentation === origin + "/docs" &&
      supports(auth.response_types_supported, "code") &&
      supports(
        auth.grant_types_supported,
        "authorization_code",
        "refresh_token",
      ) &&
      supports(auth.code_challenge_methods_supported, "S256") &&
      supports(auth.token_endpoint_auth_methods_supported, "none") &&
      supports(auth.scopes_supported, "whatsapp.read", "whatsapp.send"),
    "Invalid OAuth authorization server metadata",
  );
  const resource = await get(
    request,
    origin,
    "/.well-known/oauth-protected-resource",
  );
  requireCheck(
    resource?.resource === origin + "/mcp" &&
      supports(resource.authorization_servers, origin) &&
      resource.authorization_servers.length === 1 &&
      supports(resource.scopes_supported, "whatsapp.read", "whatsapp.send") &&
      supports(resource.bearer_methods_supported, "header"),
    "Invalid OAuth protected resource metadata",
  );

  const assets = [...files];
  for (let i = 0; i < assets.length; i += 4) {
    await Promise.all(
      assets
        .slice(i, i + 4)
        .map(([path, bytes]) => get(request, origin, path, { bytes })),
    );
  }
  return (
    "Health " +
    Math.round(elapsed) +
    " ms, anonymous status refused, both OAuth documents valid, / and " +
    (assets.length - 1) +
    " files match the commit."
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const origin = productionOrigin(
      process.env.PRODUCTION_URL,
      process.env.DEPLOY_URL,
      readFileSync(
        resolve(root, "apps/aws/terraform/production.tfvars"),
        "utf8",
      ),
    );
    const files = publicFiles(resolve(root, "apps/web/public"));
    console.log(await checkProduction({ origin, files }));
  } catch (error) {
    console.error("Production smoke failed. " + error.message);
    process.exitCode = 1;
  }
}
