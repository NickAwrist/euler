import type {
  ArtifactEntry,
  ArtifactPreview,
} from "../../../src/gen/euler/v1/workspace_pb";
import {
  downloadWorkspaceFile,
  listWorkspaceArtifacts,
  previewWorkspaceArtifact,
} from "../../persist/sessions";

export type ArtifactSource = {
  download: (path: string, signal: AbortSignal) => Promise<Blob>;
  list: (path: string, signal: AbortSignal) => Promise<ArtifactEntry[]>;
  preview: (path: string, signal: AbortSignal) => Promise<ArtifactPreview>;
};

export function workspaceArtifactSource(sessionId: string): ArtifactSource {
  return {
    download: (path, signal) => downloadWorkspaceFile(sessionId, path, signal),
    list: (path, signal) => listWorkspaceArtifacts(sessionId, path, signal),
    preview: (path, signal) =>
      previewWorkspaceArtifact(sessionId, path, signal),
  };
}
