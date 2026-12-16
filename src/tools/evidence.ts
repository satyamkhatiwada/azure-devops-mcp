// Copyright (c) 2026 satyamkhatiwada.
// Licensed under the MIT License.

// Evidence tools: capture screenshots locally and attach local files to work items
// without routing file bytes through the model (saves tokens versus base64 uploads).

import { execFile } from "child_process";
import { randomBytes } from "crypto";
import { mkdir, readdir, readFile, realpath, stat } from "fs/promises";
import * as os from "os";
import * as path from "path";
import { Readable } from "stream";
import { promisify } from "util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebApi } from "azure-devops-node-api";
import { z } from "zod";
import { elicitProject } from "../shared/elicitations.js";
import { encodeFormattedValue } from "../utils.js";

const execFileAsync = promisify(execFile);

const EVIDENCE_TOOLS = {
  wit_screenshot_capture: "wit_screenshot_capture",
  wit_work_item_attachment_add_file: "wit_work_item_attachment_add_file",
  wit_work_item_create_with_evidence: "wit_work_item_create_with_evidence",
};

/** Largest file accepted for a single attachment upload. */
const MAX_ATTACHMENT_BYTES = 60 * 1024 * 1024;
/** Longest edge of the preview image returned to the model (keeps image tokens low). */
const PREVIEW_MAX_EDGE = 1568;

const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".webp": "image/webp",
};

/** Directory where screenshots are written. Override with AZDO_MCP_SCREENSHOT_DIR. */
function getScreenshotDir(): string {
  return path.resolve(process.env.AZDO_MCP_SCREENSHOT_DIR || path.join(os.tmpdir(), "azure-devops-mcp", "screenshots"));
}

function splitDirList(value: string | undefined): string[] {
  return (value || "")
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);
}

/**
 * Folders where the OS or the user saves screenshots (Win+PrtScn and Snipping Tool save to
 * Pictures\Screenshots, which may be redirected to OneDrive), plus AZDO_MCP_SCREENSHOT_SOURCE_DIRS.
 */
async function getUserScreenshotDirs(): Promise<string[]> {
  const home = os.homedir();
  const dirs = [path.join(home, "Pictures", "Screenshots"), path.join(home, "Desktop")];
  try {
    const entries = await readdir(home, { withFileTypes: true });
    for (const entry of entries) {
      // OneDrive folders can be reparse points that do not report as plain directories.
      if (entry.name.startsWith("OneDrive") && !entry.isFile()) dirs.push(path.join(home, entry.name, "Pictures", "Screenshots"));
    }
  } catch {
    // Home directory not readable; use the defaults only.
  }
  return [...dirs, ...splitDirList(process.env.AZDO_MCP_SCREENSHOT_SOURCE_DIRS)].map((dir) => path.resolve(dir));
}

/** Finds the most recently modified image in the screenshot folders, if it is newer than maxAgeMinutes. */
async function findLatestImage(maxAgeMinutes: number): Promise<{ fullPath: string; modified: Date } | undefined> {
  const dirs = [getScreenshotDir(), ...(await getUserScreenshotDirs())];
  const cutoff = Date.now() - maxAgeMinutes * 60 * 1000;
  let latest: { fullPath: string; modified: Date } | undefined;
  for (const dir of dirs) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const fileName of names) {
      if (!(path.extname(fileName).toLowerCase() in MIME_TYPES) || fileName.includes(".preview.")) continue;
      const fullPath = path.join(dir, fileName);
      try {
        const info = await stat(fullPath);
        if (info.isFile() && info.mtimeMs >= cutoff && (!latest || info.mtimeMs > latest.modified.getTime())) latest = { fullPath, modified: info.mtime };
      } catch {
        // File vanished between listing and stat; skip it.
      }
    }
  }
  return latest;
}

/**
 * Directories a local file may be attached from: the screenshot directory, the user's
 * screenshot folders, the server's working directory, and any extra directories listed in AZDO_MCP_ATTACHMENT_DIRS
 * (separated by the OS path delimiter). This stops the model from uploading arbitrary
 * files such as credentials from elsewhere on the machine.
 */
async function getAllowedAttachmentDirs(): Promise<string[]> {
  return [getScreenshotDir(), ...(await getUserScreenshotDirs()), process.cwd(), ...splitDirList(process.env.AZDO_MCP_ATTACHMENT_DIRS)].map((dir) => path.resolve(dir));
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function resolveAllowedFile(filePath: string): Promise<{ fullPath: string; size: number }> {
  const candidate = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
  let fullPath: string;
  try {
    fullPath = await realpath(candidate);
  } catch {
    throw new Error(`File not found: ${filePath}`);
  }

  const allowedDirs = await Promise.all((await getAllowedAttachmentDirs()).map((dir) => realpath(dir).catch(() => dir)));
  if (!allowedDirs.some((dir) => isInside(fullPath, dir))) {
    throw new Error(`File '${filePath}' is outside the allowed attachment directories (${allowedDirs.join(", ")}). Add its folder to AZDO_MCP_ATTACHMENT_DIRS to allow it.`);
  }

  const info = await stat(fullPath);
  if (!info.isFile()) throw new Error(`Not a file: ${filePath}`);
  if (info.size > MAX_ATTACHMENT_BYTES) throw new Error(`File '${filePath}' is ${info.size} bytes; the limit is ${MAX_ATTACHMENT_BYTES} bytes.`);
  return { fullPath, size: info.size };
}

/** Reads width and height from a PNG header. */
function readPngSize(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function sanitizeName(name: string): string {
  return name
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60);
}

function timestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").replace(/\..+$/, "");
}

const WINDOWS_CAPTURE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AdoMcpWin32 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out RECT rect, int size);
}
'@
[AdoMcpWin32]::SetProcessDPIAware() | Out-Null
$target = $env:ADO_SHOT_TARGET
if ($target -eq 'window') {
  $title = $env:ADO_SHOT_WINDOW
  if ($title) {
    $proc = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like ('*' + $title + '*') } | Select-Object -First 1
    if (-not $proc) { throw ("No open window has a title containing '" + $title + "'") }
    $handle = $proc.MainWindowHandle
    if ([AdoMcpWin32]::IsIconic($handle)) { [AdoMcpWin32]::ShowWindow($handle, 9) | Out-Null }
    [AdoMcpWin32]::SetForegroundWindow($handle) | Out-Null
    Start-Sleep -Milliseconds 500
  } else {
    $handle = [AdoMcpWin32]::GetForegroundWindow()
  }
  $rect = New-Object AdoMcpWin32+RECT
  if ([AdoMcpWin32]::DwmGetWindowAttribute($handle, 9, [ref]$rect, 16) -ne 0) { [AdoMcpWin32]::GetWindowRect($handle, [ref]$rect) | Out-Null }
  $bounds = [System.Drawing.Rectangle]::FromLTRB($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)
} elseif ($target -eq 'region') {
  $bounds = New-Object System.Drawing.Rectangle ([int]$env:ADO_SHOT_X), ([int]$env:ADO_SHOT_Y), ([int]$env:ADO_SHOT_W), ([int]$env:ADO_SHOT_H)
} elseif ($target -eq 'primary') {
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
} else {
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
}
if ($bounds.Width -le 0 -or $bounds.Height -le 0) { throw 'The capture area is empty.' }
$bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$graphics.Dispose()
$bitmap.Save($env:ADO_SHOT_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
if ($env:ADO_SHOT_PREVIEW) {
  $max = [double]$env:ADO_SHOT_PREVIEW_MAX
  $scale = [Math]::Min(1.0, $max / [Math]::Max($bitmap.Width, $bitmap.Height))
  $pw = [Math]::Max(1, [int]($bitmap.Width * $scale))
  $ph = [Math]::Max(1, [int]($bitmap.Height * $scale))
  $preview = New-Object System.Drawing.Bitmap $pw, $ph
  $pg = [System.Drawing.Graphics]::FromImage($preview)
  $pg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $pg.DrawImage($bitmap, 0, 0, $pw, $ph)
  $pg.Dispose()
  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  $params = New-Object System.Drawing.Imaging.EncoderParameters 1
  $params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]80)
  $preview.Save($env:ADO_SHOT_PREVIEW, $codec, $params)
  $preview.Dispose()
}
$bitmap.Dispose()
`;

interface CaptureOptions {
  target: "screen" | "primary" | "window" | "region";
  windowTitle?: string;
  region?: { x: number; y: number; width: number; height: number };
  outPath: string;
  previewPath?: string;
}

async function commandExists(command: string): Promise<boolean> {
  try {
    await execFileAsync(process.platform === "win32" ? "where" : "which", [command]);
    return true;
  } catch {
    return false;
  }
}

/** Captures the screen to outPath (PNG) and, when possible, writes a downscaled JPEG to previewPath. */
async function captureScreen(options: CaptureOptions): Promise<{ previewWritten: boolean }> {
  const { target, windowTitle, region, outPath, previewPath } = options;

  if (process.platform === "win32") {
    // Inputs are passed through environment variables, never interpolated into the script.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ADO_SHOT_TARGET: target,
      ADO_SHOT_WINDOW: windowTitle ?? "",
      ADO_SHOT_X: String(region?.x ?? 0),
      ADO_SHOT_Y: String(region?.y ?? 0),
      ADO_SHOT_W: String(region?.width ?? 0),
      ADO_SHOT_H: String(region?.height ?? 0),
      ADO_SHOT_OUT: outPath,
      ADO_SHOT_PREVIEW: previewPath ?? "",
      ADO_SHOT_PREVIEW_MAX: String(PREVIEW_MAX_EDGE),
    };
    const encoded = Buffer.from(WINDOWS_CAPTURE_SCRIPT, "utf16le").toString("base64");
    try {
      await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        env,
        timeout: 30000,
        windowsHide: true,
      });
    } catch (error) {
      const stderr = String((error as { stderr?: string }).stderr ?? "");
      if (stderr.includes("ScriptContainedMaliciousContent")) {
        throw new Error(
          "Automatic screen capture was blocked by this machine's antivirus/security policy. Ask the user to take the screenshot themselves (Win+Shift+S then save, or Win+PrtScn which saves to Pictures\\Screenshots), then call this tool again with target 'latest'."
        );
      }
      // PowerShell reports errors as CLIXML; keep only the readable text.
      const readable = Array.from(stderr.matchAll(/<S S="Error">([^<]*)<\/S>/g))
        .map((match) => match[1].replace(/_x000D__x000A_/g, " ").trim())
        .filter(Boolean)
        .join(" ");
      throw new Error(readable || (error instanceof Error ? error.message.split("\n")[0] : "PowerShell screen capture failed"));
    }
    return { previewWritten: !!previewPath };
  }

  if (process.platform === "darwin") {
    if (target === "window" && windowTitle) throw new Error("Capturing a window by title is only supported on Windows. Use target 'screen' or 'region'.");
    const args = ["-x"];
    if (target === "region" && region) args.push("-R", `${region.x},${region.y},${region.width},${region.height}`);
    if (target === "primary") args.push("-m");
    args.push(outPath);
    await execFileAsync("screencapture", args, { timeout: 30000 });
    if (previewPath) {
      await execFileAsync("sips", ["-Z", String(PREVIEW_MAX_EDGE), "-s", "format", "jpeg", outPath, "--out", previewPath], { timeout: 30000 });
      return { previewWritten: true };
    }
    return { previewWritten: false };
  }

  // Linux: best effort with common tools.
  if (target === "window" || target === "region") throw new Error("On Linux only target 'screen' is supported.");
  if (await commandExists("grim")) await execFileAsync("grim", [outPath], { timeout: 30000 });
  else if (await commandExists("gnome-screenshot")) await execFileAsync("gnome-screenshot", ["-f", outPath], { timeout: 30000 });
  else if (await commandExists("import")) await execFileAsync("import", ["-window", "root", outPath], { timeout: 30000 });
  else throw new Error("No screenshot tool found. Install grim, gnome-screenshot or ImageMagick.");
  if (previewPath && (await commandExists("convert"))) {
    await execFileAsync("convert", [outPath, "-resize", `${PREVIEW_MAX_EDGE}x${PREVIEW_MAX_EDGE}>`, "-quality", "80", previewPath], { timeout: 30000 });
    return { previewWritten: true };
  }
  return { previewWritten: false };
}

interface UploadedAttachment {
  filePath: string;
  fileName: string;
  url: string;
  isImage: boolean;
}

async function uploadFiles(connection: WebApi, project: string, resolved: { fullPath: string }[]): Promise<UploadedAttachment[]> {
  const workItemApi = await connection.getWorkItemTrackingApi();
  const uploaded: UploadedAttachment[] = [];
  for (const { fullPath } of resolved) {
    const fileName = path.basename(fullPath);
    const content = await readFile(fullPath);
    const reference = await workItemApi.createAttachment({}, Readable.from(content), fileName, undefined, project);
    if (!reference?.url) throw new Error(`Upload of '${fileName}' returned no attachment URL`);
    uploaded.push({ filePath: fullPath, fileName, url: reference.url, isImage: path.extname(fileName).toLowerCase() in MIME_TYPES });
  }
  return uploaded;
}

function attachmentRelations(uploaded: UploadedAttachment[], comment?: string) {
  return uploaded.map((file) => ({
    op: "add",
    path: "/relations/-",
    value: { rel: "AttachedFile", url: file.url, attributes: { comment: comment || "" } },
  }));
}

function errorResult(prefix: string, error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown error occurred";
  return { content: [{ type: "text" as const, text: `${prefix}: ${message}` }], isError: true };
}

function configureEvidenceTools(server: McpServer, _tokenProvider: () => Promise<string>, connectionProvider: () => Promise<WebApi>) {
  // --- wit_screenshot_capture -------------------------------------------------
  const screenshotTool = server.tool(
    EVIDENCE_TOOLS.wit_screenshot_capture,
    "Take a screenshot on the user's machine and save it as a PNG file. Returns the saved file path and, by default, a small preview image so you can see what was captured and describe it. Pass the returned path to wit_work_item_create_with_evidence or wit_work_item_attachment_add_file to attach it; never re-send the image as base64. Use target 'window' with windowTitle (part of a window's title, e.g. 'Chrome' or a page title) to capture one application window (Windows only). Use target 'latest' to pick up the newest screenshot the user took themselves (Win+Shift+S / PrtScn / Snipping Tool), e.g. when they say 'I just took a screenshot' or when automatic capture is blocked.",
    {
      target: z
        .enum(["screen", "primary", "window", "region", "latest"])
        .default("screen")
        .describe(
          "What to capture: screen (all monitors), primary (main monitor), window (one window; uses windowTitle, or the foreground window after delaySeconds), region (a rectangle given by region), latest (the newest image already saved in the user's screenshot folders; nothing is captured)."
        ),
      windowTitle: z.string().optional().describe("For target 'window': text contained in the window title. The window is brought to the front before capture."),
      region: z
        .object({
          x: z.coerce.number().int().describe("Left edge in screen pixels."),
          y: z.coerce.number().int().describe("Top edge in screen pixels."),
          width: z.coerce.number().int().min(1).describe("Width in pixels."),
          height: z.coerce.number().int().min(1).describe("Height in pixels."),
        })
        .optional()
        .describe("For target 'region': the rectangle to capture."),
      delaySeconds: z.coerce.number().min(0).max(15).default(0).describe("Seconds to wait before capturing, so the user can switch to the right screen."),
      name: z.string().optional().describe("Optional short label for the file name, e.g. 'login-error'."),
      maxAgeMinutes: z.coerce.number().min(1).max(1440).default(30).describe("For target 'latest': only pick an image saved within this many minutes."),
      includePreview: z.boolean().default(true).describe("Return a downscaled preview image to look at. Set false to save tokens when you do not need to see it."),
    },
    async ({ target, windowTitle, region, delaySeconds, maxAgeMinutes, name, includePreview }) => {
      try {
        if (target === "latest") {
          const latest = await findLatestImage(maxAgeMinutes);
          if (!latest) {
            return {
              content: [{ type: "text", text: `No screenshot saved in the last ${maxAgeMinutes} minutes was found in: ${[getScreenshotDir(), ...(await getUserScreenshotDirs())].join(", ")}` }],
              isError: true,
            };
          }
          const image = await readFile(latest.fullPath);
          const size = readPngSize(image);
          const summary = { path: latest.fullPath, savedAt: latest.modified.toISOString(), width: size?.width, height: size?.height, bytes: image.length };
          const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text", text: JSON.stringify(summary, null, 2) }];
          if (includePreview && image.length <= 4 * 1024 * 1024) {
            content.push({ type: "image", data: image.toString("base64"), mimeType: MIME_TYPES[path.extname(latest.fullPath).toLowerCase()] });
          }
          return { content };
        }

        if (target === "region" && !region) return { content: [{ type: "text", text: "region is required when target is 'region'" }], isError: true };

        const dir = getScreenshotDir();
        await mkdir(dir, { recursive: true });
        const label = name ? sanitizeName(name) : "";
        const baseName = `screenshot-${timestamp()}${label ? `-${label}` : ""}-${randomBytes(2).toString("hex")}`;
        const outPath = path.join(dir, `${baseName}.png`);
        const previewPath = includePreview ? path.join(dir, `${baseName}.preview.jpg`) : undefined;

        if (delaySeconds > 0) await new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000));

        const { previewWritten } = await captureScreen({ target, windowTitle, region, outPath, previewPath });
        const fullImage = await readFile(outPath);
        const size = readPngSize(fullImage);

        const summary = { path: outPath, width: size?.width, height: size?.height, bytes: fullImage.length };
        const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text", text: JSON.stringify(summary, null, 2) }];

        if (includePreview) {
          if (previewWritten && previewPath) {
            content.push({ type: "image", data: (await readFile(previewPath)).toString("base64"), mimeType: "image/jpeg" });
          } else if (fullImage.length <= 4 * 1024 * 1024) {
            content.push({ type: "image", data: fullImage.toString("base64"), mimeType: "image/png" });
          }
        }

        return { content };
      } catch (error) {
        return errorResult("Error capturing screenshot", error);
      }
    }
  );
  screenshotTool.update({ title: "Capture screenshot" });

  // --- wit_work_item_attachment_add_file --------------------------------------
  const addFileTool = server.tool(
    EVIDENCE_TOOLS.wit_work_item_attachment_add_file,
    "Upload one or more local files (e.g. screenshots from wit_screenshot_capture, logs) and attach them to an existing work item in one step. Files are read on the server, so do not base64-encode them. Files must be in the screenshot folders (including Pictures\\Screenshots), the server's working directory, or a folder listed in AZDO_MCP_ATTACHMENT_DIRS.",
    {
      project: z.string().optional().describe("The name or ID of the Azure DevOps project. Reuse from prior context if already known. If not provided, a project selection prompt will be shown."),
      workItemId: z.coerce.number().min(1).describe("The ID of the work item to attach the files to."),
      filePaths: z.array(z.string()).min(1).max(10).describe("Local file paths to attach."),
      comment: z.string().optional().describe("Optional comment stored with each attachment."),
    },
    async ({ project, workItemId, filePaths, comment }) => {
      try {
        const files = await Promise.all(filePaths.map((filePath) => resolveAllowedFile(filePath)));
        const connection = await connectionProvider();
        let resolvedProject = project;
        if (!resolvedProject) {
          const result = await elicitProject(server, connection, "Select the Azure DevOps project containing the work item.");
          if ("response" in result) return result.response;
          resolvedProject = result.resolved;
        }

        const uploaded = await uploadFiles(connection, resolvedProject, files);
        const workItemApi = await connection.getWorkItemTrackingApi();
        const workItem = await workItemApi.updateWorkItem({}, attachmentRelations(uploaded, comment), workItemId, resolvedProject);
        if (!workItem) throw new Error("Work item not found");

        return {
          content: [{ type: "text", text: JSON.stringify({ workItemId, attachments: uploaded.map(({ fileName, url }) => ({ fileName, url })) }, null, 2) }],
        };
      } catch (error) {
        return errorResult("Error attaching files to work item", error);
      }
    }
  );
  addFileTool.update({ title: "Attach local files to work item" });

  // --- wit_work_item_create_with_evidence -------------------------------------
  const createWithEvidenceTool = server.tool(
    EVIDENCE_TOOLS.wit_work_item_create_with_evidence,
    "Create a work item (Bug, Task, User Story, Issue, ...) and attach local files such as screenshots in a single step. Write the title and text from what the user described and what you saw in the screenshot. For a Bug, put steps to reproduce, expected result and actual result in reproSteps. Images are also shown inline in the text by default.",
    {
      project: z.string().optional().describe("The name or ID of the Azure DevOps project. Reuse from prior context if already known. If not provided, a project selection prompt will be shown."),
      workItemType: z.string().default("Bug").describe("The work item type, e.g. 'Bug', 'Task', 'User Story', 'Issue'. Defaults to 'Bug'."),
      title: z.string().min(1).describe("The work item title."),
      description: z.string().optional().describe("Markdown text for System.Description. For a Bug in Agile/Scrum/CMMI processes, prefer reproSteps."),
      reproSteps: z.string().optional().describe("Markdown text for Microsoft.VSTS.TCM.ReproSteps (Bug only): steps, expected result, actual result."),
      fields: z
        .array(
          z.object({
            name: z
              .string()
              .describe(
                "Field reference name, e.g. 'Microsoft.VSTS.Common.Priority', 'Microsoft.VSTS.Common.Severity', 'System.AssignedTo', 'System.Tags', 'System.AreaPath', 'System.IterationPath'."
              ),
            value: z.string().describe("The field value."),
          })
        )
        .optional()
        .describe("Extra plain field values to set."),
      parentId: z.coerce.number().min(1).optional().describe("Optional ID of a parent work item to link under."),
      filePaths: z.array(z.string()).max(10).optional().describe("Local file paths to attach, e.g. paths returned by wit_screenshot_capture."),
      embedImages: z.boolean().default(true).describe("Also show attached images inline at the end of the repro steps (Bug) or description."),
    },
    async ({ project, workItemType, title, description, reproSteps, fields, parentId, filePaths, embedImages }) => {
      try {
        const files = await Promise.all((filePaths ?? []).map((filePath) => resolveAllowedFile(filePath)));
        const connection = await connectionProvider();
        let resolvedProject = project;
        if (!resolvedProject) {
          const result = await elicitProject(server, connection, "Select the Azure DevOps project to create the work item in.");
          if ("response" in result) return result.response;
          resolvedProject = result.resolved;
        }

        // Upload first so the work item is created with its attachments in one request.
        const uploaded = files.length > 0 ? await uploadFiles(connection, resolvedProject, files) : [];

        const isBug = workItemType.trim().toLowerCase() === "bug";
        const richText: Record<string, string> = {};
        if (description) richText["System.Description"] = description;
        if (reproSteps) richText["Microsoft.VSTS.TCM.ReproSteps"] = reproSteps;

        const images = uploaded.filter((file) => file.isImage);
        if (embedImages && images.length > 0) {
          const imageField = isBug ? "Microsoft.VSTS.TCM.ReproSteps" : "System.Description";
          const gallery = images.map((file) => `![${file.fileName}](${file.url})`).join("\n\n");
          richText[imageField] = richText[imageField] ? `${richText[imageField]}\n\n${gallery}` : gallery;
        }

        const document: { op: string; path: string; value: unknown }[] = [{ op: "add", path: "/fields/System.Title", value: title }];
        for (const [fieldName, value] of Object.entries(richText)) {
          document.push({ op: "add", path: `/fields/${fieldName}`, value: encodeFormattedValue(value, "Markdown") });
          document.push({ op: "add", path: `/multilineFieldsFormat/${fieldName}`, value: "Markdown" });
        }
        for (const { name, value } of fields ?? []) {
          document.push({ op: "add", path: `/fields/${name}`, value });
        }
        if (parentId) {
          document.push({
            op: "add",
            path: "/relations/-",
            value: { rel: "System.LinkTypes.Hierarchy-Reverse", url: `${connection.serverUrl}/_apis/wit/workItems/${parentId}` },
          });
        }
        document.push(...attachmentRelations(uploaded));

        const workItemApi = await connection.getWorkItemTrackingApi();
        const created = await workItemApi.createWorkItem(null, document, resolvedProject, workItemType);
        if (!created?.id) return { content: [{ type: "text", text: "Work item was not created" }], isError: true };

        const webUrl = `${connection.serverUrl}/${encodeURIComponent(resolvedProject)}/_workitems/edit/${created.id}`;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ id: created.id, workItemType, title, url: webUrl, attachments: uploaded.map(({ fileName, url }) => ({ fileName, url })) }, null, 2),
            },
          ],
        };
      } catch (error) {
        return errorResult("Error creating work item with evidence", error);
      }
    }
  );
  createWithEvidenceTool.update({ title: "Create work item with screenshots/attachments" });
}

export { EVIDENCE_TOOLS, configureEvidenceTools };
