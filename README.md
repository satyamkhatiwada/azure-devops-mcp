# Azure DevOps MCP: Screenshots & One-Step Bug Reporting

Raise bugs and tasks in Azure DevOps by describing them to Claude (or any MCP client). Claude looks at your screenshot, writes the title and repro steps, creates the work item and attaches the image, in one step.

> **Fork notice:** this is a fork of Microsoft's [Azure DevOps MCP Server](https://github.com/microsoft/azure-devops-mcp) (MIT License). Every original tool is included unchanged; this fork adds the screenshot and attachment tools below. It is **not** an official Microsoft project. See [NOTICE.md](NOTICE.md) for credits and the list of changes, and [README.upstream.md](README.upstream.md) for Microsoft's original documentation of all other tools.

## Table of contents

1. [What it adds](#what-it-adds)
2. [Example prompts](#example-prompts)
3. [Requirements](#requirements)
4. [Install](#install)
5. [Connect it to Claude](#connect-it-to-claude)
6. [Sign-in](#sign-in)
7. [Taking screenshots](#taking-screenshots)
8. [Settings](#settings)
9. [Security](#security)
10. [Development](#development)
11. [Staying up to date with Microsoft's version](#staying-up-to-date-with-microsofts-version)
12. [Credits and license](#credits-and-license)

## What it adds

| Tool                                 | What it does                                                                                                                                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `wit_screenshot_capture`             | Takes a screenshot (whole screen, main monitor, one window by its title, or an area) and saves it as a PNG. Claude gets a small preview to look at. With `target: "latest"` it instead picks up the newest screenshot **you** took (Win+Shift+S, PrtScn, Snipping Tool). |
| `wit_work_item_create_with_evidence` | Creates a Bug, Task, User Story, Issue, … in **one call**: title, repro steps or description (Markdown), any fields (priority, severity, assignee, tags, area, iteration), optional parent, plus attached files, with images shown inline.                               |
| `wit_work_item_attachment_add_file`  | Attaches local files (screenshots, logs) to an existing work item.                                                                                                                                                                                                       |

**Why not Microsoft's built-in upload tool?** `wit_work_item_attachment_upload` needs the file sent as base64 text through the AI model, which costs many tokens for a screenshot. These tools read files straight from disk, so the image never passes through the model again.

Everything else (work items, queries, boards, repos, pipelines, wikis, test plans, search) comes from Microsoft's server and works as documented in [README.upstream.md](README.upstream.md).

## Example prompts

- "I just took a screenshot. Raise a bug in **Payroll**: the Save button returns a 500 error on the employee form. Priority 2, assign it to me."
- "Screenshot the Chrome window, then create a task to fix the misaligned header under story 1234."
- "Attach my latest screenshot to bug 5678 with the comment 'still happening on staging'."
- "Take a screenshot in 5 seconds and log a bug for whatever error is on screen."

## Requirements

- [Node.js](https://nodejs.org/) 20 or newer
- An Azure DevOps organization and an account with permission to create work items (free **Stakeholder** access is enough)
- An MCP client such as Claude Code or Claude Desktop

## Install

```bash
git clone https://github.com/satyamkhatiwada/azure-devops-mcp.git
cd azure-devops-mcp
npm install
npm run build
```

If the build fails with `Cannot find module '@azure/msal-node-extensions'`, that optional package was skipped during install. Install it and build again:

```bash
npm install --no-save --ignore-scripts @azure/msal-node-extensions@5.3.5
npm run build
```

## Connect it to Claude

Replace `<your-org>` with your organization name (the part after `dev.azure.com/`) and use the full path to `dist/index.js`.

**Claude Code**

```bash
claude mcp add azure-devops -- node "C:/path/to/azure-devops-mcp/dist/index.js" <your-org> -d core work work-items
```

**Claude Desktop**: add this to `claude_desktop_config.json` (Windows: `%APPDATA%\Claude\claude_desktop_config.json`, macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "azure-devops": {
      "command": "node",
      "args": ["C:/path/to/azure-devops-mcp/dist/index.js", "<your-org>", "-d", "core", "work", "work-items"]
    }
  }
}
```

`-d core work work-items` loads only the tools needed for work items, which keeps the tool list (and token use) small. Leave it out to load every domain.

The server runs on **your** computer and your sign-in stays on your computer. It is not stored in your Claude account, so people who share a Claude account do not share each other's Azure DevOps access.

## Sign-in

The first time a tool is used, a browser window opens so you can sign in with your Microsoft account. No password or personal access token is stored in any config file.

- If your computer is signed into a different work account than the one used for Azure DevOps, add `--tenant <tenant-id>` after `<your-org>`.
- Other sign-in methods (`azcli`, `env`, `pat`) work as described in [README.upstream.md](README.upstream.md).

## Taking screenshots

**Automatic capture** (`target` = `screen`, `primary`, `window` or `region`):

- **Windows:** uses PowerShell and .NET. `window` finds a window whose title contains your text (e.g. `Chrome`, `Excel`, or a page title) and brings it to the front first.
- **macOS:** uses `screencapture` (`screen`, `primary`, `region`). Give your terminal or Claude app _Screen Recording_ permission.
- **Linux:** uses `grim`, `gnome-screenshot` or ImageMagick (`screen` only).

**Antivirus blocking capture.** Some security software (e.g. company-managed Microsoft Defender) blocks scripts that capture the screen. The tool then says so clearly. Do **not** disable your security software. Use the manual way:

1. Press **Win+Shift+S** (or **Win+PrtScn**) and capture the problem. Windows saves it to `Pictures\Screenshots`.
2. Tell Claude: _"I just took a screenshot, raise a bug …"_. It uses `target: "latest"` to pick up the newest image (by default saved in the last 30 minutes).

`latest` looks in: the tool's own screenshot folder, `Pictures\Screenshots` (including OneDrive's), your Desktop, and any folders in `AZDO_MCP_SCREENSHOT_SOURCE_DIRS`. The Snipping Tool saves to `Pictures\Screenshots` automatically when "Automatically save screenshots" is on in its settings.

## Settings

Optional environment variables (folder lists are separated by `;` on Windows and `:` on macOS/Linux):

| Variable                          | Default                               | Purpose                                                      |
| --------------------------------- | ------------------------------------- | ------------------------------------------------------------ |
| `AZDO_MCP_SCREENSHOT_DIR`         | `<temp>/azure-devops-mcp/screenshots` | Where automatic screenshots are saved.                       |
| `AZDO_MCP_SCREENSHOT_SOURCE_DIRS` | _(none)_                              | Extra folders where `latest` looks for your own screenshots. |
| `AZDO_MCP_ATTACHMENT_DIRS`        | _(none)_                              | Extra folders files may be attached from.                    |

With Claude Code, pass them with `-e`, for example:

```bash
claude mcp add azure-devops -e AZDO_MCP_ATTACHMENT_DIRS="C:/Users/me/Documents/bug-logs" -- node "C:/path/to/azure-devops-mcp/dist/index.js" <your-org>
```

## Security

- **Attachments are limited to known folders:** the screenshot folders above, the folder the server runs in, and `AZDO_MCP_ATTACHMENT_DIRS`. Anything else (for example SSH keys or credential files) is refused, even if the AI asks for it. Maximum file size is 60 MB.
- **Screenshots show whatever is on screen.** Close or hide sensitive windows before capturing, and check the preview before the bug is created.
- **Screenshots stay local** until you ask for them to be attached. Delete old ones from the screenshot folder when you no longer need them.
- **Sign-in tokens** are handled by Microsoft's authentication libraries, exactly as in the original server.

## Development

```bash
npm run build          # compile to dist/
npm test               # run all tests
npm run eslint         # lint
npm run format         # format with Prettier
npm run validate-tools # check tool and parameter names
```

The fork's code lives in [`src/tools/evidence.ts`](src/tools/evidence.ts), with tests in [`test/src/tools/evidence.test.ts`](test/src/tools/evidence.test.ts). Changes to Microsoft's files are kept to a few lines (see [NOTICE.md](NOTICE.md)) so that merging their updates stays easy.

## Staying up to date with Microsoft's version

```bash
git remote add upstream https://github.com/microsoft/azure-devops-mcp.git   # once
git fetch upstream
git merge upstream/main
npm install && npm run build && npm test
```

Conflicts, if any, are usually limited to `src/tools.ts` and `src/shared/tool-annotations.ts`.

## Credits and license

- Original **Azure DevOps MCP Server** © Microsoft Corporation, MIT License: https://github.com/microsoft/azure-devops-mcp
- Screenshot and attachment additions © 2026 satyamkhatiwada, MIT License

See [LICENSE.md](LICENSE.md) and [NOTICE.md](NOTICE.md). This project is not affiliated with or endorsed by Microsoft. Azure DevOps is a trademark of Microsoft Corporation.
