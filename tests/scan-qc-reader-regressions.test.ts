import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const qcReaderPath = path.resolve(process.cwd(), 'src/routes/scan/components/QcReaderView.svelte');
const qcReaderSource = readFileSync(qcReaderPath, 'utf8');

describe('QcReaderView toast and open-issue badge regressions (PR #239)', () => {
  it('excludes resolved QC issues from the per-page red problem counter badge', () => {
    expect(qcReaderSource).toContain(
      "chapterQcIssues.filter((q: any) => q.page_number === page.index && q.status !== 'RESOLVED')"
    );
  });

  it('captures issue.status before await update() so resolved/reopened toasts are not inverted', () => {
    const updateStatusStart = qcReaderSource.indexOf('action="?/updateQcStatus"');
    expect(updateStatusStart).toBeGreaterThan(-1);
    const slice = qcReaderSource.slice(updateStatusStart, updateStatusStart + 420);

    const captureIdx = slice.indexOf("const wasOpen = issue.status === 'OPEN';");
    const updateIdx = slice.indexOf('await update();');
    const toastIdx = slice.indexOf(
      "showToast(wasOpen ? 'Apontamento marcado como resolvido.' : 'Apontamento reaberto.');"
    );

    expect(captureIdx).toBeGreaterThan(-1);
    expect(updateIdx).toBeGreaterThan(captureIdx);
    expect(toastIdx).toBeGreaterThan(updateIdx);
    expect(slice).toContain("result.type !== 'failure' && result.type !== 'error'");
  });

  it('captures issuePageNumber before await update() so createQcIssue toast never prints "página null"', () => {
    const createIssueStart = qcReaderSource.indexOf('action="?/createQcIssue"');
    expect(createIssueStart).toBeGreaterThan(-1);
    const slice = qcReaderSource.slice(createIssueStart, createIssueStart + 480);

    const captureIdx = slice.indexOf('const reportedPage = issuePageNumber ?? currentPage ?? 1;');
    const updateIdx = slice.indexOf('await update();');
    const toastIdx = slice.indexOf('showToast(`Problema apontado na página ${reportedPage}.`);');

    expect(captureIdx).toBeGreaterThan(-1);
    expect(updateIdx).toBeGreaterThan(captureIdx);
    expect(toastIdx).toBeGreaterThan(updateIdx);
    expect(slice).not.toContain('página ${issuePageNumber}');
    expect(slice).toContain("result.type !== 'failure' && result.type !== 'error'");
  });
});
