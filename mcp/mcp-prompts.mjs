import { z } from 'zod';
import { ErrorCode, GetPromptRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

export const PROMPT_DEFINITIONS = [
  {
    name: 'health-first-safe-start',
    title: 'Health Check & Safe Session Start',
    description: 'Verify bridge health, loaded Revit version, active document identity/revision, and modeling mode before any model work.',
    argsSchema: {
      goal: z.string().min(1).max(400).optional().describe('Short summary of the task you plan to perform in Revit.')
    },
    buildMessages({ goal } = {}) {
      return [{
        role: 'user',
        content: {
          type: 'text',
          text: [
            'Start this Revit session safely before touching the model:',
            '1. Call `revit_bridge_health` and verify zero version drift (`staleServer`) and live bridge reachability.',
            '2. Call `revit_context_get` to capture `documentIdentity`, `documentRevision`, `isWorkshared`, and active `modelingMode`.',
            '3. If the model is workshared (`IsWorkshared=true`), carry explicit `expectedUniqueId` / `identity` on every edit or delete.',
            '4. Report the active document, Revit year, and modeling mode concisely before proposing any write plan.',
            goal ? `Target task: ${goal}` : null
          ].filter(Boolean).join('\n')
        }
      }];
    }
  },
  {
    name: 'cad-to-bim-kickoff',
    title: 'CAD-to-BIM 4-Step Gate & Staged Modeling',
    description: 'Run read-only CAD preflight, judge drawing completeness, confirm Fast vs Precision mode, and build floor-by-floor with zero-omission reconciliation.',
    argsSchema: {
      cadPath: z.string().min(1).max(500).describe('Absolute local path to the reference DWG/DXF file.'),
      scope: z.string().min(1).max(200).optional().describe('Target floor or discipline scope (e.g., 1F Architecture + Structure).')
    },
    buildMessages({ cadPath, scope }) {
      return [{
        role: 'user',
        content: {
          type: 'text',
          text: [
            `Run the CAD-to-BIM preflight gate for \`${cadPath}\`${scope ? ` (scope: ${scope})` : ''}:`,
            '1. Read CAD structure read-only via `revit_cad_profile`, `revit_cad_preflight`, and `revit_cad_semantic_extract`.',
            '2. Judge drawing completeness (levels, grids, wall/column/beam/slab dimensions, openings, stairs, and missing/ambiguous items).',
            '3. Stop at the user confirmation gate to confirm proceeding and confirm Fast vs Precision mode (`revit_modeling_kickoff_request`).',
            '4. Before delivery, reconcile against CAD via `revit_cad_completeness_diff` and verify 0 critical omissions and 0 family/material mismatches.'
          ].join('\n')
        }
      }];
    }
  },
  {
    name: 'mep-coordination-review',
    title: 'MEP Clash, Clearance & Continuity Coordination',
    description: 'Inspect MEP disconnects, hard clashes, headroom clearance, and produce bounded coordination proposals with rollback-safe preview.',
    argsSchema: {
      minHeadroomMm: z.string().optional().describe('Minimum required bare headroom clearance in millimeters (default 2200).')
    },
    buildMessages({ minHeadroomMm } = {}) {
      const headroom = minHeadroomMm || '2200';
      return [{
        role: 'user',
        content: {
          type: 'text',
          text: [
            `Run an MEP coordination review with minimum headroom ${headroom} mm:`,
            '1. Pin active document & revision via `revit_context_get`.',
            '2. Run `revit_mep_disconnects`, `revit_collision_check` (using cooperative budget on large models), and `revit_coordination_continuity_review`.',
            '3. Separate registered non-bearing wall crossings from real structural/MEP hard clashes.',
            '4. Propose bounded offsets/reductions (`revit_mep_clash_resolve_plan` / `revit_mep_reroute_plan`) with explicit assumptions and before/after clearance table.'
          ].join('\n')
        }
      }];
    }
  },
  {
    name: 'pre-delivery-audit',
    title: 'Pre-Delivery Closure & Readiness Gate',
    description: 'Run full model audit, BOQ health check, PDF vector QA, IFC4/IDS validation, and revit_delivery_readiness closure.',
    argsSchema: {
      modelingMode: z.enum(['fast', 'precision']).optional().describe('Delivery strictness mode (fast or precision).')
    },
    buildMessages({ modelingMode = 'precision' } = {}) {
      return [{
        role: 'user',
        content: {
          type: 'text',
          text: [
            `Execute the pre-delivery readiness audit in \`${modelingMode}\` mode:`,
            '1. Run `revit_audit_run` (`auditScope: "full"`), ensuring `coverageComplete: true` (never pass a partial scan as clean).',
            '2. Run `revit_boq_extract` with BOQ health check and `revit_drawing_audit` for sheet overlaps/out-of-frame viewports.',
            '3. Validate exported PDFs (`revit_pdf_qa`) and IFC4/IDS compliance (`revit_ifc_validate_ids`) when deliverables exist.',
            '4. Aggregate all same-revision SHA-256 receipts into `revit_delivery_readiness` and report every Blocker, Warning, and Unknown item.'
          ].join('\n')
        }
      }];
    }
  },
  {
    name: 'batch-document-audit',
    title: 'Closed-Document Batch Audit (Detach-Safe)',
    description: 'Audit 1 to 100 closed local .rvt copies safely using detach=true without modifying source files.',
    argsSchema: {
      fileList: z.string().min(1).max(2000).describe('Comma- or newline-separated local .rvt file paths to audit.')
    },
    buildMessages({ fileList }) {
      return [{
        role: 'user',
        content: {
          type: 'text',
          text: [
            'Run a read-only closed-document batch audit on these local RVT files:',
            fileList,
            '',
            'Rules:',
            '1. Call `revit_document_batch` with `close: "discard"` and `detach: true` for workshared files.',
            '2. Never touch already-open documents or sync with central.',
            '3. Summarize per-file warnings, counts, errors, and any `assumptions` or skipped files in a single Markdown table.'
          ].join('\n')
        }
      }];
    }
  }
];

export function registerMcpPrompts(server) {
  const byName = new Map();
  for (const def of PROMPT_DEFINITIONS) {
    byName.set(def.name, {
      def,
      validator: def.argsSchema ? z.object(def.argsSchema) : null
    });
    server.registerPrompt(
      def.name,
      {
        title: def.title,
        description: def.description,
        argsSchema: def.argsSchema
      },
      args => ({
        description: def.description,
        messages: def.buildMessages(args)
      })
    );
  }
  // Allow MCP clients to omit `arguments` (undefined) for prompts whose parameters are all optional.
  if (server?.server && typeof server.server.setRequestHandler === 'function') {
    server.server.setRequestHandler(GetPromptRequestSchema, async request => {
      const entry = byName.get(request.params.name);
      if (!entry) {
        throw new McpError(ErrorCode.InvalidParams, `Prompt ${request.params.name} not found`);
      }
      const rawArgs = request.params.arguments ?? {};
      if (entry.validator) {
        const parsed = entry.validator.safeParse(rawArgs);
        if (!parsed.success) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Invalid arguments for prompt ${request.params.name}: ${parsed.error.message}`
          );
        }
        return {
          description: entry.def.description,
          messages: entry.def.buildMessages(parsed.data)
        };
      }
      return {
        description: entry.def.description,
        messages: entry.def.buildMessages(rawArgs)
      };
    });
  }
  return PROMPT_DEFINITIONS.map(d => d.name);
}
