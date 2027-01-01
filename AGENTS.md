<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `add_connector` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.
<!-- LOVABLE:END -->

## Project rules
- Imported School Hub backend lives in src/server/backend and runs through src/server/appdeploy-sdk.ts (AppDeploy SDK shim over Supabase `app_documents` + `app_transact` RPC + `app-files` bucket), served by src/routes/api/$.ts. Why: preserves the original business logic unchanged.
- Imported screens live in src/legacy and call /api via src/lib/appdeploy-client.ts with the Supabase session token. Why: drop-in replacement for @appdeploy/client.
- Shared database contracts live in src/server/database-contracts.ts and tenantRepository wraps the existing SDK; use these for validation, bounded complete reads and transaction guards to avoid extra connections or divergent contracts.
- Authorization remains in platform.ts; active tenant membership and school scope precede grants, and matching explicit denies precede administrator and delegated allowances, to fail closed consistently.
- Audit/history writes are append-only through the SDK; database-owner tamper resistance must be independently verified because the SDK cannot constrain direct privileged SQL.
- Audit and event readers share school-scope checks and suppress unattributed tenant-wide events for school-limited members; this prevents cross-module history views from bypassing record isolation.
