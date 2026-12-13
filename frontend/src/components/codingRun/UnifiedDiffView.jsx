import React, { useMemo, useState } from "react";

function parsePatchSections(patchText) {
  const sections = [];
  let current = null;

  String(patchText || "").split("\n").forEach((line) => {
    const header = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      current = { path: header[2], lines: [] };
      sections.push(current);
      return;
    }
    if (!current && line) {
      current = { path: "Patch", lines: [] };
      sections.push(current);
    }
    if (current) current.lines.push(line);
  });

  return sections.map((section) => {
    const additions = section.lines.filter((line) => line.startsWith("+") && !line.startsWith("+++" )).length;
    const deletions = section.lines.filter((line) => line.startsWith("-") && !line.startsWith("---" )).length;
    return { ...section, additions, deletions };
  });
}

function lineClass(line) {
  if (line.startsWith("@@")) return "diff-line diff-line--hunk";
  if (line.startsWith("+") && !line.startsWith("+++")) return "diff-line diff-line--addition";
  if (line.startsWith("-") && !line.startsWith("---")) return "diff-line diff-line--deletion";
  if (line.startsWith("\\")) return "diff-line diff-line--meta";
  return "diff-line";
}

function UnifiedDiffView({ patchText = "", changedFiles = [], additions = 0, deletions = 0 }) {
  const [selectedPath, setSelectedPath] = useState("");
  const sections = useMemo(() => parsePatchSections(patchText), [patchText]);
  const files = useMemo(() => {
    const paths = [...new Set([
      ...sections.map((section) => section.path),
      ...(Array.isArray(changedFiles) ? changedFiles : []),
    ])];
    return paths.map((path) => {
      const section = sections.find((item) => item.path === path);
      return {
        path,
        additions: section?.additions ?? (paths.length === 1 ? Number(additions) || 0 : 0),
        deletions: section?.deletions ?? (paths.length === 1 ? Number(deletions) || 0 : 0),
      };
    });
  }, [sections, changedFiles, additions, deletions]);
  const visibleSections = sections.filter((section) => !selectedPath || section.path === selectedPath);

  return (
    <section className="diff-view" aria-label="Unified diff">
      <div className="diff-toolbar">
        <div className="diff-file-filters" role="group" aria-label="Changed file filters">
          {files.length > 0 && (
            <button
              type="button"
              className={!selectedPath ? "diff-filter active" : "diff-filter"}
              aria-pressed={!selectedPath}
              onClick={() => setSelectedPath("")}
            >
              All files
            </button>
          )}
          {files.map((file) => (
            <button
              key={file.path}
              type="button"
              className={selectedPath === file.path ? "diff-filter active" : "diff-filter"}
              aria-pressed={selectedPath === file.path}
              onClick={() => setSelectedPath(file.path)}
              title={file.path}
            >
              <span>{file.path}</span>
              <b className="diff-addition-count">+{file.additions}</b>
              <b className="diff-deletion-count">−{file.deletions}</b>
            </button>
          ))}
        </div>
        <div className="diff-total" aria-label={`${additions} additions and ${deletions} deletions`}>
          <strong>+{Number(additions) || 0}</strong>
          <span>/</span>
          <strong>−{Number(deletions) || 0}</strong>
        </div>
      </div>

      {visibleSections.length === 0 || visibleSections.every((section) => section.lines.length === 0) ? (
        <p className="diff-empty">No changes are available yet.</p>
      ) : (
        <div className="diff-sections">
          {visibleSections.map((section) => (
            <section className="diff-file" key={section.path} aria-label={`Diff for ${section.path}`}>
              <h4>{section.path}</h4>
              <pre className="diff-code">
                {section.lines.map((line, index) => (
                  <span className={lineClass(line)} key={`${section.path}-${index}`}>
                    <span className="diff-line-number" aria-hidden="true">{index + 1}</span>
                    <span className="diff-line-content">{line || " "}</span>
                  </span>
                ))}
              </pre>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}

export { UnifiedDiffView, parsePatchSections };
