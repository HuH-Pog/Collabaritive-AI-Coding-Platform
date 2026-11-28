"use client";

import { useRef, useState } from "react";
import type * as Y from "yjs";
import { Download } from "lucide-react";
import type { WorkspaceEntry } from "./FileExplorer";

type Props = {
  doc: Y.Doc | null;
  roomName: string;
  ready: boolean;
};

type ExportEntry =
  | {
      kind: "file";
      path: string;
      content: string;
    }
  | {
      kind: "folder";
      path: string;
    };

// Capture all metadata and source text synchronously.
// Changes received while ZIP generation runs won't alter this snapshot.
function captureProject(doc: Y.Doc): ExportEntry[] {
  const entries = Array.from(
    doc.getMap<WorkspaceEntry>("files").values()
  );

  if (entries.length === 0) {
    throw new Error("There are no files or folders to export.");
  }

  if (entries.length > 500) {
    throw new Error("Export supports up to 500 files and folders.");
  }

  const byId = new Map(
    entries.map((entry) => [entry.id, entry])
  );

  if (byId.size !== entries.length) {
    throw new Error("The workspace contains duplicate entry IDs.");
  }

  const usedPaths = new Set<string>();
  const snapshot: ExportEntry[] = [];
  const encoder = new TextEncoder();

  let totalBytes = 0;

  for (const entry of entries) {
    const parts: string[] = [];
    const visited = new Set<string>();

    let current: WorkspaceEntry = entry;

    // Build the path from the file/folder up to the workspace root.
    while (true) {
      if (visited.has(current.id)) {
        throw new Error(
          `A folder cycle prevents exporting "${entry.name}".`
        );
      }

      visited.add(current.id);

      if (
        !current.name ||
        current.name.length > 80 ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(current.name)
      ) {
        throw new Error(
          `The name "${current.name}" cannot be exported safely.`
        );
      }

      parts.unshift(current.name);

      if (current.parentId === null) break;

      const parent = byId.get(current.parentId);

      if (!parent || parent.kind !== "folder") {
        throw new Error(
          `The parent folder for "${entry.name}" is missing.`
        );
      }

      current = parent;
    }

    const path = parts.join("/");

    // Match the workspace's case-insensitive name rules.
    const pathKey = path.toLowerCase();

    if (usedPaths.has(pathKey)) {
      throw new Error(
        `Multiple workspace entries use the path "${path}".`
      );
    }

    usedPaths.add(pathKey);

    if (entry.kind === "folder") {
      snapshot.push({
        kind: "folder",
        path,
      });
    } else {
      const content = doc.getText(entry.textKey).toString();

      totalBytes += encoder.encode(content).byteLength;

      if (totalBytes > 10 * 1024 * 1024) {
        throw new Error("Export source exceeds the 10 MB limit.");
      }

      snapshot.push({
        kind: "file",
        path,
        content,
      });
    }
  }

  return snapshot;
}

export default function ExportProjectButton({
  doc,
  roomName,
  ready,
}: Props) {
  const exportingRef = useRef(false);

  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");

  async function exportProject() {
    if (!doc || !ready || exportingRef.current) return;

    exportingRef.current = true;
    setExporting(true);
    setError("");

    try {
      // Capture before the first await.
      const snapshot = captureProject(doc);

      // Load ZIP generation only when requested.
      const { default: JSZip } = await import("jszip");
      const zip = new JSZip();

      for (const entry of snapshot) {
        if (entry.kind === "folder") {
          // Explicit folder entries preserve empty folders.
          zip.folder(entry.path);
        } else {
          zip.file(entry.path, entry.content);
        }
      }

      const blob = await zip.generateAsync({
        type: "blob",
        compression: "DEFLATE",
        compressionOptions: {
          level: 6,
        },
      });

      const safeName =
        roomName
          .trim()
          .replace(/[^a-zA-Z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 60) || "project";

      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");

      link.href = url;
      link.download = `${safeName}.zip`;

      document.body.appendChild(link);
      link.click();
      link.remove();

      // Give the browser time to start the download.
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not export the project."
      );
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  }

  return (
    <div className="project-export">
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={!doc || !ready || exporting}
        onClick={() => void exportProject()}
        title="Download the shared project as a ZIP file"
      >
        <Download size={14} aria-hidden="true" />
        {exporting ? "Exporting…" : "Export ZIP"}
      </button>

      {error && (
        <span className="project-export-error" role="alert">
          {error}
        </span>
      )}

      <style jsx>{`
        /* Room workspace: project ZIP export */
        .project-export {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 8px;
          min-width: 0;
        }

        .project-export-error {
          max-width: 260px;
          font-size: 12px;
          color: var(--accent-rose, #ef4444);
          overflow-wrap: anywhere;
        }
      `}</style>
    </div>
  );
}