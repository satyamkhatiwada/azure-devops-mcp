// Copyright (c) 2026 satyamkhatiwada.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebApi } from "azure-devops-node-api";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import { configureEvidenceTools } from "../../../src/tools/evidence";

jest.mock("../../../src/shared/elicitations", () => ({ elicitProject: jest.fn() }));

type Handler = (args: Record<string, unknown>) => Promise<{ content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean }>;

describe("evidence tools", () => {
  let server: McpServer;
  let screenshotDir: string;
  let mockApi: { createAttachment: jest.Mock; createWorkItem: jest.Mock; updateWorkItem: jest.Mock };
  let connectionProvider: jest.Mock;

  // Minimal valid PNG header (8-byte signature + IHDR with width 4, height 3).
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.from([0, 0, 0, 4, 0, 0, 0, 3, 8, 2, 0, 0, 0])]);

  function handler(name: string): Handler {
    const call = (server.tool as jest.Mock).mock.calls.find(([toolName]) => toolName === name);
    if (!call) throw new Error(`${name} not registered`);
    return call[call.length - 1] as Handler;
  }

  beforeEach(() => {
    screenshotDir = mkdtempSync(path.join(os.tmpdir(), "evidence-test-"));
    process.env.AZDO_MCP_SCREENSHOT_DIR = screenshotDir;
    server = { tool: jest.fn().mockReturnValue({ update: jest.fn() }) } as unknown as McpServer;
    mockApi = {
      createAttachment: jest.fn(async (_headers, _stream, fileName: string) => ({ url: `https://dev.azure.com/org/_apis/wit/attachments/${fileName}` })),
      createWorkItem: jest.fn(async () => ({ id: 123 })),
      updateWorkItem: jest.fn(async () => ({ id: 42 })),
    };
    connectionProvider = jest.fn(async () => ({ serverUrl: "https://dev.azure.com/org", getWorkItemTrackingApi: async () => mockApi }) as unknown as WebApi);
    configureEvidenceTools(server, jest.fn(), connectionProvider);
  });

  afterEach(() => {
    delete process.env.AZDO_MCP_SCREENSHOT_DIR;
    rmSync(screenshotDir, { recursive: true, force: true });
  });

  it("registers the three evidence tools", () => {
    const names = (server.tool as jest.Mock).mock.calls.map(([name]) => name);
    expect(names).toEqual(["wit_screenshot_capture", "wit_work_item_attachment_add_file", "wit_work_item_create_with_evidence"]);
  });

  it("returns the newest saved screenshot for target 'latest'", async () => {
    const older = path.join(screenshotDir, "older.png");
    const newer = path.join(screenshotDir, "newer.png");
    writeFileSync(older, png);
    writeFileSync(newer, png);
    const past = new Date(Date.now() - 60_000);
    utimesSync(older, past, past);

    const result = await handler("wit_screenshot_capture")({ target: "latest", delaySeconds: 0, maxAgeMinutes: 30, includePreview: true });

    expect(result.isError).toBeUndefined();
    const summary = JSON.parse(result.content[0].text as string);
    expect(path.basename(summary.path)).toBe("newer.png");
    expect(summary).toMatchObject({ width: 4, height: 3 });
    expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
  });

  it("rejects attaching files outside the allowed folders without connecting", async () => {
    const outside = path.join(path.parse(os.tmpdir()).root, "Windows", "win.ini");

    const result = await handler("wit_work_item_attachment_add_file")({ project: "P", workItemId: 1, filePaths: [outside] });

    expect(result.isError).toBe(true);
    expect(connectionProvider).not.toHaveBeenCalled();
    expect(mockApi.createAttachment).not.toHaveBeenCalled();
  });

  it("uploads local files and links them to an existing work item", async () => {
    const file = path.join(screenshotDir, "shot.png");
    writeFileSync(file, png);

    const result = await handler("wit_work_item_attachment_add_file")({ project: "P", workItemId: 42, filePaths: [file], comment: "evidence" });

    expect(result.isError).toBeUndefined();
    expect(mockApi.createAttachment).toHaveBeenCalledWith({}, expect.anything(), "shot.png", undefined, "P");
    expect(mockApi.updateWorkItem).toHaveBeenCalledWith(
      {},
      [{ op: "add", path: "/relations/-", value: { rel: "AttachedFile", url: "https://dev.azure.com/org/_apis/wit/attachments/shot.png", attributes: { comment: "evidence" } } }],
      42,
      "P"
    );
  });

  it("creates a bug with repro steps, inline image, parent link and attachment in one request", async () => {
    const file = path.join(screenshotDir, "bug.png");
    writeFileSync(file, png);

    const result = await handler("wit_work_item_create_with_evidence")({
      project: "My Project",
      workItemType: "Bug",
      title: "Save fails",
      reproSteps: "1. Click Save\n\nActual: <error>",
      fields: [{ name: "Microsoft.VSTS.Common.Priority", value: "2" }],
      parentId: 7,
      filePaths: [file],
      embedImages: true,
    });

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text as string)).toMatchObject({ id: 123, url: "https://dev.azure.com/org/My%20Project/_workitems/edit/123" });
    const [, document, project, type] = mockApi.createWorkItem.mock.calls[0];
    expect(project).toBe("My Project");
    expect(type).toBe("Bug");
    const attachmentUrl = "https://dev.azure.com/org/_apis/wit/attachments/bug.png";
    expect(document).toEqual([
      { op: "add", path: "/fields/System.Title", value: "Save fails" },
      { op: "add", path: "/fields/Microsoft.VSTS.TCM.ReproSteps", value: `1. Click Save\n\nActual: &lt;error&gt;\n\n![bug.png](${attachmentUrl})` },
      { op: "add", path: "/multilineFieldsFormat/Microsoft.VSTS.TCM.ReproSteps", value: "Markdown" },
      { op: "add", path: "/fields/Microsoft.VSTS.Common.Priority", value: "2" },
      { op: "add", path: "/relations/-", value: { rel: "System.LinkTypes.Hierarchy-Reverse", url: "https://dev.azure.com/org/_apis/wit/workItems/7" } },
      { op: "add", path: "/relations/-", value: { rel: "AttachedFile", url: attachmentUrl, attributes: { comment: "" } } },
    ]);
  });

  it("puts embedded images in the description for non-bug types", async () => {
    const file = path.join(screenshotDir, "task.png");
    writeFileSync(file, png);

    await handler("wit_work_item_create_with_evidence")({ project: "P", workItemType: "Task", title: "Fix layout", filePaths: [file], embedImages: true });

    const [, document] = mockApi.createWorkItem.mock.calls[0];
    expect(document).toContainEqual({ op: "add", path: "/fields/System.Description", value: "![task.png](https://dev.azure.com/org/_apis/wit/attachments/task.png)" });
  });
});
