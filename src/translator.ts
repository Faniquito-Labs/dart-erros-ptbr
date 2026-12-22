export type DictionaryEntry = [
  enProblem: string,
  enCorrection: string,
  ptProblem: string,
  ptCorrection: string,
  translatablePlaceholders?: number[],
];

export interface Dictionary {
  entries: DictionaryEntry[];
  byCode: Record<string, number[]>;
  values?: Record<string, string>;
}

export interface Translation {
  problem: string;
  correction: string;
  translated: boolean;
}

interface Template {
  index: number;
  full: RegExp;
  problemOnly: RegExp;
  groups: number[];
  problemGroups: number[];
  weight: number;
  anchors: string[];
}

const placeholder = /\{(\d+)\}/g;
const wordToken = /[a-z0-9_]{3,}/gi;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const extractAnchors = (enProblem: string, enCorrection: string): string[] => {
  const source = `${enProblem} ${enCorrection}`.replace(placeholder, ' ');
  const tokens = source.match(wordToken) ?? [];
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  // Prioriza palavras mais longas (mais discriminantes) para reduzir colisões
  unique.sort((a, b) => b.length - a.length);
  return unique.slice(0, 3);
};

const extractMessageTokens = (message: string): string[] => {
  const tokens = message.match(wordToken);
  if (!tokens) return [];
  return [...new Set(tokens.map((t) => t.toLowerCase()))];
};

const compile = (template: string): { source: string; groups: number[] } => {
  const groups: number[] = [];
  let source = '';
  let last = 0;
  for (const match of template.matchAll(placeholder)) {
    source += escape(template.slice(last, match.index)).replace(/\s+/g, '\\s*');
    const n = Number(match[1]);
    const seen = groups.indexOf(n);
    if (seen >= 0) {
      source += `\\${seen + 1}`;
    } else {
      groups.push(n);
      source += '([^\\n]*?)';
    }
    last = match.index! + match[0].length;
  }
  source += escape(template.slice(last)).replace(/\s+/g, '\\s*');
  return { source, groups };
};

const fill = (template: string, values: Map<number, string>, capitalize: number[] = []) => {
  const lead = /^\{(\d+)\}/.exec(template);
  const text = template
    .replace(placeholder, (whole, n) => values.get(Number(n)) ?? whole)
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,;:])$/g, '$1')
    .trim();
  return lead && capitalize.includes(Number(lead[1])) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
};

const normalize = (s: string) => s.replace(/\r\n/g, '\n').trim();

export class Translator {
  private templates: Template[];
  private readonly byCode = new Map<string, Template[]>();
  private readonly byKeyword = new Map<string, Template[]>();
  private readonly unindexedFallback: Template[] = [];
  private readonly cache = new Map<string, Translation>();

  constructor(private readonly dictionary: Dictionary) {
    const allTemplates: Template[] = dictionary.entries.map(([enProblem, enCorrection], index) => {
      const problem = compile(enProblem);
      const full = enCorrection ? compile(`${enProblem}\n${enCorrection}`) : problem;
      const weight = (enProblem + enCorrection).replace(placeholder, '').replace(/\W/g, '').length;
      return {
        index,
        full: new RegExp(`^${full.source}$`),
        problemOnly: new RegExp(`^${problem.source}$`),
        groups: full.groups,
        problemGroups: problem.groups,
        weight,
        anchors: extractAnchors(enProblem, enCorrection),
      };
    });

    for (const [code, indexes] of Object.entries(dictionary.byCode)) {
      this.byCode.set(
        code,
        indexes.map((i) => allTemplates[i]).sort((a, b) => b.weight - a.weight),
      );
    }

    this.templates = allTemplates.filter((t) => t.weight >= 12).sort((a, b) => b.weight - a.weight);

    for (const t of this.templates) {
      if (t.anchors.length === 0) {
        this.unindexedFallback.push(t);
        continue;
      }
      // Usa a âncora mais longa como chave primária para manter o índice enxuto
      const key = t.anchors[0];
      const bucket = this.byKeyword.get(key);
      if (bucket) {
        bucket.push(t);
      } else {
        this.byKeyword.set(key, [t]);
      }
    }
  }

  translate(rawMessage: string, code?: string): Translation {
    const message = normalize(rawMessage);
    const key = `${code ?? ''}\u0000${message}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    const result =
      (code && this.match(message, this.byCode.get(code.toLowerCase()) ?? [])) ||
      this.matchFallback(message) ||
      this.untranslated(message);

    if (this.cache.size > 5000) this.cache.clear();
    this.cache.set(key, result);
    return result;
  }

  private matchFallback(message: string): Translation | undefined {
    const tokens = extractMessageTokens(message);
    if (tokens.length === 0 && this.unindexedFallback.length === 0) return undefined;

    const seen = new Set<number>();
    const candidates: Template[] = [];

    for (const token of tokens) {
      const bucket = this.byKeyword.get(token);
      if (!bucket) continue;
      for (const t of bucket) {
        if (seen.has(t.index)) continue;
        seen.add(t.index);
        candidates.push(t);
      }
    }

    for (const t of this.unindexedFallback) {
      if (seen.has(t.index)) continue;
      seen.add(t.index);
      candidates.push(t);
    }

    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => b.weight - a.weight);
    return this.match(message, candidates);
  }

  private match(message: string, candidates: Template[]): Translation | undefined {
    const newline = message.indexOf('\n');
    const problemPart = newline >= 0 ? message.slice(0, newline) : message;
    const rest = newline >= 0 ? message.slice(newline + 1).trim() : '';

    for (const t of candidates) {
      const m = t.full.exec(message);
      if (m) return this.render(t, t.groups, m);
    }
    for (const t of candidates) {
      const m = t.problemOnly.exec(problemPart);
      if (m) return this.render(t, t.problemGroups, m, rest);
    }
    return undefined;
  }

  private render(t: Template, groups: number[], m: RegExpExecArray, correctionAsIs?: string): Translation {
    const [enProblem, , ptProblem, ptCorrection, translatable] = this.dictionary.entries[t.index];
    const known = this.dictionary.values ?? {};
    const values = new Map<number, string>();
    groups.forEach((n, i) => {
      const raw = m[i + 1];
      values.set(n, translatable?.includes(n) && Object.hasOwn(known, raw.trim()) ? known[raw.trim()] : raw);
    });
    return {
      problem: fill(ptProblem, values, translatable),
      correction: correctionAsIs ?? fill(ptCorrection, values, translatable),
      translated: !/^\{\d+\}$/.test(enProblem),
    };
  }

  private untranslated(message: string): Translation {
    const newline = message.indexOf('\n');
    return newline >= 0
      ? { problem: message.slice(0, newline), correction: message.slice(newline + 1).trim(), translated: false }
      : { problem: message, correction: '', translated: false };
  }
}