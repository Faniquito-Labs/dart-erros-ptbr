import * as vscode from 'vscode';
import type { Translation } from './translator';

export interface ProblemEntry {
  uri: vscode.Uri;
  diagnostic: vscode.Diagnostic;
  translation: Translation;
  code: string;
  line: number;
  column: number;
}

export type ProblemNode =
  | { kind: 'file'; uri: vscode.Uri; items: ProblemEntry[] }
  | { kind: 'item'; entry: ProblemEntry };

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export class ProblemsPtBrProvider implements vscode.TreeDataProvider<ProblemNode> {
  private readonly emitter = new vscode.EventEmitter<ProblemNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  private groups: { uri: vscode.Uri; items: ProblemEntry[] }[] = [];
  private totalCount = 0;
  private errorsOnly = false;

  get isErrorsOnly(): boolean {
    return this.errorsOnly;
  }

  get total(): number {
    return this.totalCount;
  }

  toggleErrorsOnly(): void {
    this.errorsOnly = !this.errorsOnly;
    this.emitter.fire();
  }

  refresh(entriesByUri: [vscode.Uri, ProblemEntry[]][]): void {
    const filtered = entriesByUri
      .map(([uri, items]) => {
        const scoped = this.errorsOnly
          ? items.filter((item) => item.diagnostic.severity === vscode.DiagnosticSeverity.Error)
          : items.slice();

        // Ordena os problemas dentro do arquivo por linha, coluna e desempate determinístico
        scoped.sort(
          (a, b) =>
            a.diagnostic.range.start.line - b.diagnostic.range.start.line ||
            a.diagnostic.range.start.character - b.diagnostic.range.start.character ||
            compareStrings(a.code, b.code) ||
            compareStrings(a.diagnostic.message, b.diagnostic.message),
        );

        return { uri, items: scoped };
      })
      .filter((group) => group.items.length > 0)
      .sort((a, b) => compareStrings(a.uri.fsPath, b.uri.fsPath));

    this.groups = filtered;
    this.totalCount = filtered.reduce((sum, group) => sum + group.items.length, 0);
    this.emitter.fire();
  }

  getTreeItem(element: ProblemNode): vscode.TreeItem {
    if (element.kind === 'file') {
      const item = new vscode.TreeItem(element.uri, vscode.TreeItemCollapsibleState.Expanded);
      item.description = `${element.items.length}`;
      item.contextValue = 'fileGroup';
      return item;
    }

    const { entry } = element;
    const firstLine = entry.diagnostic.message.split('\n')[0];
    const label = entry.translation.problem || firstLine;
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);

    const location = `${entry.line}:${entry.column}`;
    item.description = entry.code ? `${entry.code} · ${location}` : location;
    item.iconPath = this.severityIcon(entry.diagnostic.severity);
    item.tooltip = this.buildTooltip(entry);
    item.command = {
      command: 'dartErrosPtbr.openDiagnostic',
      title: 'Abrir diagnóstico',
      arguments: [entry.uri, entry.diagnostic.range],
    };

    return item;
  }

  getChildren(element?: ProblemNode): ProblemNode[] {
    // Sem element = raiz da árvore (lista de arquivos)
    if (!element) {
      return this.groups.map((group) => ({
        kind: 'file',
        uri: group.uri,
        items: group.items,
      }));
    }

    // Com element de arquivo = diagnósticos daquele arquivo
    if (element.kind === 'file') {
      return element.items.map((entry) => ({
        kind: 'item',
        entry,
      }));
    }

    return [];
  }

  dispose(): void {
    this.emitter.dispose();
  }

  private severityIcon(severity: vscode.DiagnosticSeverity): vscode.ThemeIcon {
    switch (severity) {
      case vscode.DiagnosticSeverity.Error:
        return new vscode.ThemeIcon('error', new vscode.ThemeColor('problemsErrorIcon.foreground'));
      case vscode.DiagnosticSeverity.Warning:
        return new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
      default:
        return new vscode.ThemeIcon('info', new vscode.ThemeColor('problemsInfoIcon.foreground'));
    }
  }

  private buildTooltip(entry: ProblemEntry): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${entry.translation.problem}**\n\n`);

    if (entry.translation.correction) {
      md.appendMarkdown(`*Correção sugerida:* ${entry.translation.correction}\n\n`);
    }

    md.appendMarkdown(`---\n**Original (EN):**\n\n\`${entry.diagnostic.message}\``);
    return md;
  }
}