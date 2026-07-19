import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolError } from '../errors/agent-actionable.js';

const execFileAsync = promisify(execFile);

// Local image capture for konsulto_attach_evidence's `source` option.
//
// MCP clients never pipe chat-attachment bytes to MCP servers — a screenshot
// pasted into Claude Desktop reaches the model's vision input only. Because
// this server runs locally over stdio, we can route the same image through
// the OS instead: read it off the clipboard, or pick the newest file in the
// OS screenshots folder. macOS and Windows only; both paths shell out to OS
// built-ins (osascript / powershell) so consultants install nothing extra.

export interface CapturedImage {
  bytes: Buffer;
  filename: string;
  mimeType: string;
  /** Human-readable origin for the tool's JSON echo. */
  sourceDetail: string;
  /** File mtime age — latest-screenshot only; the OS clipboard has no timestamp. */
  ageSeconds?: number;
  capturedPath?: string;
}

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg'];

const UNSUPPORTED_OS_HINT =
  'Local capture is only supported on macOS and Windows. Save the image to ' +
  'a file and pass filePath instead.';

const NO_CLIPBOARD_IMAGE_HINT =
  'No image on the clipboard. Ask the user to copy a screenshot to the ' +
  'clipboard (macOS: Cmd+Ctrl+Shift+4, Windows: Win+Shift+S), or to drag ' +
  'the image file into the chat so its path can be passed as filePath.';

function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'konsulto-mcp-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

export async function captureClipboardImage(): Promise<CapturedImage> {
  const os = platform();
  if (os !== 'darwin' && os !== 'win32') throw new ToolError(UNSUPPORTED_OS_HINT);

  return withTempDir(async (dir) => {
    const outPath = join(dir, 'clipboard.png');

    if (os === 'darwin') {
      // «class PNGf» coercion errors (-1700) when the clipboard holds no image.
      const script = [
        `set outFile to POSIX file ${JSON.stringify(outPath)}`,
        'set fh to open for access outFile with write permission',
        'try',
        '  write (the clipboard as «class PNGf») to fh',
        '  close access fh',
        'on error errMsg number errNum',
        '  close access fh',
        '  error errMsg number errNum',
        'end try',
      ].join('\n');
      try {
        await execFileAsync('osascript', ['-e', script]);
      } catch (err: any) {
        // -1700 = coercion failure: clipboard holds no image. Anything else
        // (osascript blocked, sandboxing, …) is a different problem — say so.
        const detail = String(err?.stderr ?? err?.message ?? err);
        if (detail.includes('-1700')) throw new ToolError(NO_CLIPBOARD_IMAGE_HINT);
        throw new ToolError(`Clipboard read failed: ${detail.trim()}`);
      }
    } else {
      // -STA: WinForms clipboard access requires a single-threaded apartment.
      const script = [
        "$ErrorActionPreference='Stop'",
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        '$img=[System.Windows.Forms.Clipboard]::GetImage()',
        'if($null -eq $img){ exit 3 }',
        `$img.Save('${outPath.replace(/'/g, "''")}',[System.Drawing.Imaging.ImageFormat]::Png)`,
      ].join('; ');
      try {
        await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', script]);
      } catch (err: any) {
        if (err?.code === 3) throw new ToolError(NO_CLIPBOARD_IMAGE_HINT);
        throw new ToolError(`Clipboard read failed: ${err?.message ?? err}`);
      }
    }

    const bytes = await readFile(outPath).catch(() => {
      throw new ToolError(NO_CLIPBOARD_IMAGE_HINT);
    });
    if (!bytes.byteLength) throw new ToolError(NO_CLIPBOARD_IMAGE_HINT);

    return {
      bytes,
      filename: `clipboard-${timestampSlug()}.png`,
      mimeType: 'image/png',
      sourceDetail: 'OS clipboard (age unknown — the clipboard has no timestamp)',
    };
  });
}

// ---------------------------------------------------------------------------
// Latest screenshot file
// ---------------------------------------------------------------------------

async function screenshotFolders(): Promise<string[]> {
  const os = platform();
  if (os === 'darwin') {
    // Users can relocate the screenshots folder; the default is ~/Desktop.
    try {
      const { stdout } = await execFileAsync('defaults', [
        'read',
        'com.apple.screencapture',
        'location',
      ]);
      const configured = stdout.trim().replace(/^~(?=\/|$)/, homedir());
      if (configured) return [configured];
    } catch {
      // key not set — fall through to the default
    }
    return [join(homedir(), 'Desktop')];
  }
  if (os === 'win32') {
    const candidates = [join(homedir(), 'Pictures', 'Screenshots')];
    if (process.env.OneDrive) {
      candidates.push(join(process.env.OneDrive, 'Pictures', 'Screenshots'));
    }
    return candidates;
  }
  throw new ToolError(UNSUPPORTED_OS_HINT);
}

export async function captureLatestScreenshot(
  foldersOverride?: string[],
): Promise<CapturedImage> {
  const folders = foldersOverride ?? (await screenshotFolders());

  let newest: { path: string; name: string; mtimeMs: number } | null = null;
  const denied: string[] = [];
  for (const folder of folders) {
    let entries: string[];
    try {
      entries = await readdir(folder);
    } catch (err: any) {
      // macOS TCC (EPERM) must not masquerade as "no screenshots" — the fix
      // is a privacy-settings grant, not taking another screenshot.
      if (err?.code === 'EPERM' || err?.code === 'EACCES') denied.push(folder);
      continue;
    }
    for (const name of entries) {
      const lower = name.toLowerCase();
      if (!IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext))) continue;
      const full = join(folder, name);
      const info = await stat(full).catch(() => null);
      if (!info?.isFile()) continue;
      if (!newest || info.mtimeMs > newest.mtimeMs) {
        newest = { path: full, name, mtimeMs: info.mtimeMs };
      }
    }
  }

  if (!newest) {
    if (denied.length) {
      throw new ToolError(
        `The OS denied read access to ${denied.join(' and ')}. On macOS, ` +
          'grant the MCP host app (Claude Desktop / terminal) access to the ' +
          'folder under System Settings → Privacy & Security → Files and ' +
          'Folders, then retry. Alternatively pass the image path as filePath.',
      );
    }
    throw new ToolError(
      `No screenshot images found in ${folders.join(' or ')}. Ask the user ` +
        'to take a screenshot, or to drag the image file into the chat so ' +
        'its path can be passed as filePath.',
    );
  }

  return {
    bytes: await readFile(newest.path),
    filename: newest.name,
    mimeType: newest.name.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
    sourceDetail: `newest image in ${folders.join(' / ')}`,
    ageSeconds: Math.max(0, Math.round((Date.now() - newest.mtimeMs) / 1000)),
    capturedPath: newest.path,
  };
}

// ---------------------------------------------------------------------------
// Preview echo — downscaled JPEG the tool returns as MCP image content so the
// model can visually verify the grab before linking it to a finding.
// ---------------------------------------------------------------------------

const PREVIEW_MAX_DIMENSION = 1024;
const PREVIEW_MAX_BYTES = 1_500_000;

export async function makeImagePreview(
  bytes: Buffer,
  mimeType: string,
): Promise<{ data: string; mimeType: string } | null> {
  const os = platform();
  if (os !== 'darwin' && os !== 'win32') return null;

  try {
    return await withTempDir(async (dir) => {
      const inPath = join(dir, mimeType === 'image/jpeg' ? 'in.jpg' : 'in.png');
      const outPath = join(dir, 'preview.jpg');
      await writeFile(inPath, bytes);

      if (os === 'darwin') {
        await execFileAsync('sips', [
          '-s', 'format', 'jpeg',
          '-s', 'formatOptions', '70',
          '-Z', String(PREVIEW_MAX_DIMENSION),
          inPath,
          '--out', outPath,
        ]);
      } else {
        const q = (p: string) => `'${p.replace(/'/g, "''")}'`;
        const script = [
          "$ErrorActionPreference='Stop'",
          'Add-Type -AssemblyName System.Drawing',
          `$src=[System.Drawing.Image]::FromFile(${q(inPath)})`,
          `$scale=[Math]::Min(1.0, ${PREVIEW_MAX_DIMENSION} / [double][Math]::Max($src.Width,$src.Height))`,
          '$w=[int][Math]::Max(1,$src.Width*$scale)',
          '$h=[int][Math]::Max(1,$src.Height*$scale)',
          '$bmp=New-Object System.Drawing.Bitmap $w,$h',
          '$g=[System.Drawing.Graphics]::FromImage($bmp)',
          '$g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
          '$g.DrawImage($src,0,0,$w,$h)',
          "$enc=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }",
          '$ep=New-Object System.Drawing.Imaging.EncoderParameters 1',
          '$ep.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality,[long]70)',
          `$bmp.Save(${q(outPath)},$enc,$ep)`,
          '$g.Dispose();$bmp.Dispose();$src.Dispose()',
        ].join('; ');
        await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script]);
      }

      const preview = await readFile(outPath);
      if (!preview.byteLength || preview.byteLength > PREVIEW_MAX_BYTES) return null;
      return { data: preview.toString('base64'), mimeType: 'image/jpeg' };
    });
  } catch {
    // Preview is best-effort — the upload already succeeded; the JSON echo
    // notes the missing preview so the model falls back to filename/age checks.
    return null;
  }
}

export function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) {
    const h = Math.floor(seconds / 3600);
    const m = Math.round((seconds % 3600) / 60);
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  return `${Math.round(seconds / 86400)}d`;
}
