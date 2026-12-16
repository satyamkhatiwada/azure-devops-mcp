# Notice

This project is a fork of **Azure DevOps MCP Server** by Microsoft Corporation:
https://github.com/microsoft/azure-devops-mcp

- Original work: Copyright (c) Microsoft Corporation. Licensed under the MIT License (see [LICENSE.md](LICENSE.md)).
- Additions in this fork: Copyright (c) 2026 satyamkhatiwada. Licensed under the MIT License.

## What this fork changes

Added:

- `src/tools/evidence.ts`: the `wit_screenshot_capture`, `wit_work_item_attachment_add_file` and `wit_work_item_create_with_evidence` tools
- `test/src/tools/evidence.test.ts`: tests for those tools
- `README.md` (new) and `NOTICE.md`; the original README is kept as [README.upstream.md](README.upstream.md)

Modified:

- `src/tools.ts`: registers the new tools in the `work-items` domain
- `src/shared/tool-annotations.ts` and `test/src/tool-annotations.test.ts`: annotations for the new tools
- `eslint.config.mjs`: copyright header rule for files added in this fork
- `package.json` / `package-lock.json`: package name and repository metadata

All other files are Microsoft's, unchanged.

## Trademarks

This project is not affiliated with, endorsed by, or supported by Microsoft. "Microsoft", "Azure" and "Azure DevOps" are trademarks of Microsoft Corporation, used here only to describe what this software works with. See [Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks/usage/general).
