"use client";

import { useRef, useState } from "react";
import type { JSZipObject } from "jszip";
import { Upload } from "lucide-react";

export type ImportEntry =
  | { kind: "folder"; path: string }
  | { kind: "file"; path: string; content: string };

type Props = {
  language: string;
  ready: boolean;
  onImport: (
    entries: ImportEntry[],
    folderName: string
  ) => Promise<void>;
};

interface ZipSourceStream {
  on(
    event: "data",
    callback: (chunk: Uint8Array) => void
  ): ZipSourceStream;

  on(
    event: "error",
    callback: (error: Error) => void
  ): ZipSourceStream;

  on(
    event: "end",
    callback: () => void
  ): ZipSourceStream;

  pause(): ZipSourceStream;
  resume(): ZipSourceStream;
}

type StreamableZipObject = JSZipObject & {
  internalStream(type: "uint8array"): ZipSourceStream;
};

// Read incrementally, checking actual decompressed size.
function readSource(
  entry: JSZipObject,
  budget: { used: number }
): Promise<string> {
  return new Promise((resolve, reject) => {
    const stream = (entry as StreamableZipObject)
  .internalStream("uint8array");
    const decoder = new TextDecoder("utf-8", { fatal: true });

    let text = "";
    let settled = false;

    function fail(error: unknown) {
      if (settled) return;
      settled = true;
      stream.pause();
      reject(error);
    }

    stream.on("data", (chunk: Uint8Array) => {
      if (settled) return;

      budget.used += chunk.byteLength;

      if (budget.used > 50_000) {
        fail(new Error("Imported source exceeds 50 KB."));
        return;
      }

      try {
        text += decoder.decode(chunk, { stream: true });
      } catch {
        fail(new Error(`"${entry.name}" is not valid UTF-8 text.`));
      }
    });

    stream.on("error", fail);

    stream.on("end", () => {
      if (settled) return;

      try {
        text += decoder.decode();

        if (text.includes("\0")) {
          throw new Error(`"${entry.name}" appears to be a binary file.`);
        }

        settled = true;
        resolve(text);
      } catch (error) {
        fail(error);
      }
    });

    stream.resume();
  });
}

async function inspectZip(
  file: File,
  language: string
): Promise<ImportEntry[]> {
  if (!file.name.toLowerCase().endsWith(".zip")) {
    throw new Error("Choose a ZIP file.");
  }

  if (file.size > 2 * 1024 * 1024) {
    throw new Error("The ZIP file must be smaller than 2 MB.");
  }

  const extension =
    language === "python"
      ? ".py"
      : language === "javascript"
        ? ".js"
        : null;

  if (!extension) throw new Error("Unsupported room language.");

  const { default: JSZip } = await import("jszip");

  const zip = await JSZip.loadAsync(await file.arrayBuffer(), {
    createFolders: false,
  });

  const archiveEntries = Object.values(zip.files);

  if (archiveEntries.length > 500) {
    throw new Error("The ZIP contains too many entries.");
  }

  const files: ImportEntry[] = [];
  const folders = new Set<string>();
  const seen = new Map<string, string>();
  const budget = { used: 0 };

  function register(path: string) {
    const key = path.toLowerCase();
    const previous = seen.get(key);

    if (previous && previous !== path) {
      throw new Error(`Conflicting paths: "${previous}" and "${path}".`);
    }

    seen.set(key, path);
  }

  for (const entry of archiveEntries) {
    const original =
      (entry as JSZipObject & { unsafeOriginalName?: string })
        .unsafeOriginalName ?? entry.name;

    const path = entry.dir
      ? entry.name.replace(/\/$/, "")
      : entry.name;

    const originalPath = entry.dir
      ? original.replace(/\/$/, "")
      : original;

    const parts = path.split("/");

    if (
      path !== originalPath ||
      path.length > 240 ||
      !parts.every((part) =>
        /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(part)
      )
    ) {
      throw new Error(`Invalid archive path: "${original}".`);
    }

    register(path);

    // Record parent folders even when the ZIP omits directory entries.
    for (let depth = 1; depth < parts.length; depth++) {
      const parent = parts.slice(0, depth).join("/");
      register(parent);
      folders.add(parent);
    }

    if (entry.dir) {
      folders.add(path);
      continue;
    }

    if (!path.endsWith(extension)) {
      throw new Error(
        `This room accepts ${extension} source files. Remove "${path}" from the ZIP.`
      );
    }

    if (files.length >= 50) {
      throw new Error("Import supports at most 50 source files.");
    }

    const content = await readSource(entry, budget);

    files.push({
      kind: "file",
      path,
      content,
    });
  }

  if (files.length === 0) {
    throw new Error("The ZIP contains no compatible source files.");
  }

  const filePaths = new Set(
    files.map((entry) => entry.path.toLowerCase())
  );

  for (const folder of folders) {
    if (filePaths.has(folder.toLowerCase())) {
      throw new Error(`"${folder}" is used as both a file and folder.`);
    }
  }

  if (folders.size + files.length > 499) {
    throw new Error("Import supports at most 499 entries plus its root folder.");
  }

  return [
    ...Array.from(folders)
      .sort(
        (a, b) =>
          a.split("/").length - b.split("/").length ||
          a.localeCompare(b)
      )
      .map((path): ImportEntry => ({ kind: "folder", path })),
    ...files.sort((a, b) => a.path.localeCompare(b.path)),
  ];
}

export default function ImportProjectButton({
  language,
  ready,
  onImport,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const busyRef = useRef(false);

  const [entries, setEntries] = useState<ImportEntry[]>([]);
  const [folderName, setFolderName] = useState("imported-project");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function inspect(file: File) {
    if (busyRef.current) return;

    busyRef.current = true;
    setBusy(true);
    setError("");
    setEntries([]);

    try {
      const preview = await inspectZip(file, language);
      setEntries(preview);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not read the ZIP."
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function applyImport() {
    if (!ready || busyRef.current || !entries.length) return;

    busyRef.current = true;
    setBusy(true);
    setError("");

    try {
      await onImport(entries, folderName.trim());
      dialogRef.current?.close();
      setEntries([]);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not import the project."
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={!ready}
        onClick={() => {
          setError("");
          setEntries([]);
          dialogRef.current?.showModal();
        }}
      >
        <Upload size={14} aria-hidden="true" />
        Import ZIP
      </button>

      <dialog
        ref={dialogRef}
        className="import-dialog"
        aria-labelledby="import-title"
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <div className="import-content">
          <header>
            <strong id="import-title">Import project ZIP</strong>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={() => dialogRef.current?.close()}
            >
              Close
            </button>
          </header>

          <p>
            Files will be added inside a new folder.
            A checkpoint is saved before importing.
          </p>

          <label htmlFor="import-folder">New folder name</label>

          <input
            id="import-folder"
            className="form-input"
            value={folderName}
            onChange={(event) => setFolderName(event.target.value)}
            maxLength={80}
            disabled={busy}
          />

          <label htmlFor="import-zip">Project ZIP</label>

          <input
            id="import-zip"
            type="file"
            accept=".zip"
            disabled={busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";

              if (file) void inspect(file);
            }}
          />

          <small>
            Up to 50 source files, 50 KB of source and a 2 MB ZIP.
            Use .py files for Python rooms or .js files for JavaScript rooms.
          </small>

          {entries.length > 0 && (
            <div className="import-preview">
              <strong>Preview</strong>
              <ul>
                {entries.map((entry) => (
                  <li key={entry.path}>
                    {folderName || "new-folder"}/{entry.path}
                    {entry.kind === "folder" ? "/" : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {error && <p role="alert" className="import-error">{error}</p>}

          <button
            type="button"
            className="btn btn-primary"
            disabled={
              !ready || busy || !entries.length || !folderName.trim()
            }
            onClick={() => void applyImport()}
          >
            {busy ? "Processing…" : "Save checkpoint and import"}
          </button>
        </div>
      </dialog>

      <style jsx>{`
        /* Room workspace: ZIP import and preview */
        .import-dialog {
          width: min(640px, 92vw);
          max-height: 85vh;
          padding: 0;
          border: 1px solid #334155;
          border-radius: 12px;
          background: #0b1720;
          color: #e2e8f0;
        }

        .import-dialog::backdrop {
          background: rgba(0, 0, 0, 0.6);
        }

        .import-content {
          display: grid;
          gap: 14px;
          padding: 20px;
        }

        header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
        }

        p,
        small {
          margin: 0;
          line-height: 1.6;
        }

        small {
          color: #94a3b8;
        }

        .import-preview {
          max-height: 260px;
          overflow: auto;
          padding: 12px;
          border: 1px solid #334155;
          border-radius: 8px;
        }

        ul {
          padding-left: 18px;
          font-family: var(--font-mono, monospace);
          font-size: 12px;
          overflow-wrap: anywhere;
        }

        .import-error {
          color: #f87171;
        }
      `}</style>
    </>
  );
}