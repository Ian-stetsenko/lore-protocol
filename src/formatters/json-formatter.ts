import type { IOutputFormatter, ErrorMessage } from '../interfaces/output-formatter.js';
import type {
  FormattableQueryResult,
  FormattableValidationResult,
  FormattableStalenessResult,
  FormattableTraceResult,
  FormattableDoctorResult,
} from '../types/output.js';
import type { LoreTrailers } from '../types/domain.js';

/** Result fields that `--compact` leaves out (omitted, never null). */
const COMPACT_OMITTED_FIELDS: ReadonlySet<string> = new Set([
  'commit',
  'author',
  'body',
  'files_changed',
]);

/** Pretty-print indent for full output; compact output is a single line. */
const FULL_DETAIL_INDENT = 2;

export class JsonFormatter implements IOutputFormatter {
  formatQueryResult(data: FormattableQueryResult): string {
    const { result, supersessionMap, visibleTrailers, detail } = data;
    const isCompact = detail === 'compact';

    const fullResults = result.atoms.map((atom) => {
      const supersession = supersessionMap.get(atom.loreId);
      return {
        lore_id: atom.loreId,
        commit: atom.commitHash,
        date: atom.date.toISOString(),
        author: atom.author,
        intent: atom.intent,
        body: atom.body,
        trailers: this.serializeTrailers(atom.trailers, visibleTrailers),
        files_changed: [...atom.filesChanged],
        superseded: supersession?.superseded ?? false,
        superseded_by: supersession?.supersededBy ?? null,
      };
    });
    const results = isCompact ? fullResults.map(omitCompactFields) : fullResults;

    return JSON.stringify(
      {
        lore_version: '1.0',
        command: result.command,
        target: result.target,
        target_type: result.targetType,
        meta: {
          total_atoms: result.meta.totalAtoms,
          filtered_atoms: result.meta.filteredAtoms,
          oldest: result.meta.oldest?.toISOString() ?? null,
          newest: result.meta.newest?.toISOString() ?? null,
          ...(isCompact ? { compact: true } : {}),
        },
        results,
      },
      null,
      isCompact ? undefined : FULL_DETAIL_INDENT,
    );
  }

  formatValidationResult(data: FormattableValidationResult): string {
    return JSON.stringify(
      {
        lore_version: '1.0',
        valid: data.valid,
        summary: {
          errors: data.summary.errors,
          warnings: data.summary.warnings,
          commits_checked: data.summary.commitsChecked,
        },
        results: data.results.map((r) => ({
          commit: r.commit,
          lore_id: r.loreId,
          valid: r.valid,
          issues: r.issues.map((issue) => ({
            severity: issue.severity,
            rule: issue.rule,
            message: issue.message,
          })),
        })),
      },
      null,
      2,
    );
  }

  formatStalenessResult(data: FormattableStalenessResult): string {
    return JSON.stringify(
      {
        lore_version: '1.0',
        stale_atoms: data.atoms.map((report) => ({
          lore_id: report.atom.loreId,
          commit: report.atom.commitHash,
          date: report.atom.date.toISOString(),
          author: report.atom.author,
          intent: report.atom.intent,
          reasons: report.reasons.map((r) => ({
            signal: r.signal,
            description: r.description,
          })),
        })),
      },
      null,
      2,
    );
  }

  formatTraceResult(data: FormattableTraceResult): string {
    return JSON.stringify(
      {
        lore_version: '1.0',
        root: {
          lore_id: data.root.loreId,
          commit: data.root.commitHash,
          date: data.root.date.toISOString(),
          author: data.root.author,
          intent: data.root.intent,
        },
        edges: data.edges.map((edge) => ({
          from: edge.from,
          to: edge.to,
          relationship: edge.relationship,
          resolved: edge.targetAtom !== null,
          target_atom: edge.targetAtom
            ? {
                lore_id: edge.targetAtom.loreId,
                commit: edge.targetAtom.commitHash,
                date: edge.targetAtom.date.toISOString(),
                author: edge.targetAtom.author,
                intent: edge.targetAtom.intent,
              }
            : null,
        })),
      },
      null,
      2,
    );
  }

  formatDoctorResult(data: FormattableDoctorResult): string {
    return JSON.stringify(
      {
        lore_version: '1.0',
        checks: data.checks.map((check) => ({
          name: check.name,
          status: check.status,
          message: check.message,
          details: [...check.details],
        })),
        summary: {
          errors: data.summary.errors,
          warnings: data.summary.warnings,
          info: data.summary.info,
        },
      },
      null,
      2,
    );
  }

  formatSuccess(message: string, data?: Record<string, unknown>): string {
    return JSON.stringify(
      {
        lore_version: '1.0',
        success: true,
        message,
        ...(data ?? {}),
      },
      null,
      2,
    );
  }

  formatError(code: number, messages: readonly ErrorMessage[]): string {
    return JSON.stringify(
      {
        lore_version: '1.0',
        error: true,
        code,
        messages: messages.map((msg) => ({
          severity: msg.severity,
          rule: msg.rule ?? null,
          field: msg.field ?? null,
          message: msg.message,
        })),
      },
      null,
      2,
    );
  }

  /**
   * Structured formatters carry warnings in the result payload (e.g. the
   * `warnings` array of a success result), never as a separate stderr
   * document, so there is nothing to print here.
   */
  formatWarnings(_messages: readonly ErrorMessage[]): string {
    return '';
  }

  private serializeTrailers(
    trailers: LoreTrailers,
    visibleTrailers: readonly string[] | 'all',
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {};

    const shouldShow = (key: string): boolean => {
      if (visibleTrailers === 'all') return true;
      return visibleTrailers.includes(key);
    };

    result['lore_id'] = trailers['Lore-id'];

    if (shouldShow('Constraint') && trailers.Constraint.length > 0) {
      result['constraint'] = [...trailers.Constraint];
    }
    if (shouldShow('Rejected') && trailers.Rejected.length > 0) {
      result['rejected'] = [...trailers.Rejected];
    }
    if (shouldShow('Confidence') && trailers.Confidence !== null) {
      result['confidence'] = trailers.Confidence;
    }
    if (shouldShow('Scope-risk') && trailers['Scope-risk'] !== null) {
      result['scope_risk'] = trailers['Scope-risk'];
    }
    if (shouldShow('Reversibility') && trailers.Reversibility !== null) {
      result['reversibility'] = trailers.Reversibility;
    }
    if (shouldShow('Directive') && trailers.Directive.length > 0) {
      result['directive'] = [...trailers.Directive];
    }
    if (shouldShow('Tested') && trailers.Tested.length > 0) {
      result['tested'] = [...trailers.Tested];
    }
    if (shouldShow('Not-tested') && trailers['Not-tested'].length > 0) {
      result['not_tested'] = [...trailers['Not-tested']];
    }
    if (shouldShow('Supersedes') && trailers.Supersedes.length > 0) {
      result['supersedes'] = [...trailers.Supersedes];
    }
    if (shouldShow('Depends-on') && trailers['Depends-on'].length > 0) {
      result['depends_on'] = [...trailers['Depends-on']];
    }
    if (shouldShow('Related') && trailers.Related.length > 0) {
      result['related'] = [...trailers.Related];
    }

    // Include custom trailers
    for (const [key, values] of trailers.custom) {
      if (values.length > 0) {
        result[key.toLowerCase().replace(/-/g, '_')] = [...values];
      }
    }

    return result;
  }
}

/** Copy of a serialized result without the fields `--compact` leaves out. */
function omitCompactFields(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).filter(([field]) => !COMPACT_OMITTED_FIELDS.has(field)),
  );
}
