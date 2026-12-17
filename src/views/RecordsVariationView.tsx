import React, { useMemo, useState } from 'react';
import { Columns3, Layers, Pencil, Plus, SlidersHorizontal, Sparkles, Table2, Trash2, UserCheck, X } from 'lucide-react';
import {
  extractCustomFieldsFromConfig,
  mergeVariationCatalog,
  type VariationDescriptor,
  type VariationFieldSpec,
} from '../apps/variations/registry.ts';
import {
  Button,
  EmptyState,
  Input,
  SectionHeader,
  Select,
  StatusLabel,
  Surface,
} from '../packages/forgecore-ui/index.tsx';
import type {
  AiReviewItem,
  AiSourceType,
  OrganizationMember,
  TenantModule,
  TenantRecord,
} from '../packages/forgecore-api-client/index.ts';
import { AiCaptureReviewPanel } from '../components/AiCaptureReviewPanel.tsx';

interface RecordsVariationViewProps {
  modules: TenantModule[];
  records: TenantRecord[];
  members: OrganizationMember[];
  currentUserEmail: string;
  onToggleModule: (moduleKey: string, enabled: boolean) => Promise<void>;
  onCreateModule: (payload: {
    appName: string;
    recordNoun: string;
    domainSummary?: string;
    statuses: string[];
    supportsPipelineBoard: boolean;
    boardLabel?: string;
  }) => Promise<void>;
  onDeleteModule: (moduleKey: string) => Promise<void>;
  onSaveModuleSchema: (
    moduleKey: string,
    payload: {
      customFields?: VariationFieldSpec[];
      statuses?: string[];
      supportsPipelineBoard?: boolean;
      boardLabel?: string;
    },
  ) => Promise<void>;
  onCreateRecord: (payload: {
    moduleKey: string;
    title: string;
    status: string;
    dataJson: Record<string, unknown>;
  }) => Promise<void>;
  onUpdateRecord: (
    id: number,
    payload: { title?: string; status?: string; dataJson?: Record<string, unknown> },
  ) => Promise<void>;
  onUpdateRecordStatus: (id: number, status: string) => Promise<void>;
  onDeleteRecord: (id: number) => Promise<void>;
  aiReviews?: AiReviewItem[];
  aiMigrationRequired?: boolean;
  onExtractAiCapture?: (payload: {
    sourceType: AiSourceType;
    targetModuleKey: string;
    filename?: string;
    mimeType?: string;
    contentBase64?: string;
    textInput?: string;
  }) => Promise<boolean>;
  onApproveAiReview?: (reviewId: number, payload?: { title?: string; status?: string }) => Promise<void>;
  onRejectAiReview?: (reviewId: number, reviewNote?: string) => Promise<void>;
}

const PAGE_SIZE = 25;

function formatRecordFields(dataJson: Record<string, unknown>): string {
  const entries = Object.entries(dataJson ?? {}).filter(
    ([, val]) => val !== undefined && val !== null && String(val).trim() !== '',
  );
  if (entries.length === 0) return '';
  return entries.map(([k, v]) => `${k}: ${String(v)}`).join(' · ');
}

function getMergedFields(
  descriptor: VariationDescriptor,
  modules: TenantModule[],
): VariationFieldSpec[] {
  const mod = modules.find((m) => m.moduleKey === descriptor.moduleKey);
  const custom = extractCustomFieldsFromConfig(mod?.configJson);
  const seen = new Set(descriptor.fields.map((f) => f.key));
  const merged = [...descriptor.fields];
  for (const field of custom) {
    if (!seen.has(field.key)) {
      seen.add(field.key);
      merged.push(field);
    }
  }
  return merged;
}

function toFieldKey(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'custom_field';
}

export const RecordsVariationView: React.FC<RecordsVariationViewProps> = ({
  modules,
  records,
  members,
  currentUserEmail,
  onToggleModule,
  onCreateModule,
  onDeleteModule,
  onSaveModuleSchema,
  onCreateRecord,
  onUpdateRecord,
  onUpdateRecordStatus,
  onDeleteRecord,
  aiReviews = [],
  aiMigrationRequired = false,
  onExtractAiCapture,
  onApproveAiReview,
  onRejectAiReview,
}) => {
  const catalog = useMemo(() => mergeVariationCatalog(modules), [modules]);
  const assignableMembers = useMemo(
    () => members.filter((m) => m.status !== 'suspended'),
    [members],
  );

  const [activeModuleKey, setActiveModuleKey] = useState<string>('all');
  const [viewMode, setViewMode] = useState<'table' | 'board'>('table');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [assignedToMeOnly, setAssignedToMeOnly] = useState(false);
  const [page, setPage] = useState(1);

  // Create variation module state
  const [showNewModule, setShowNewModule] = useState(false);
  const [showAiCapture, setShowAiCapture] = useState(false);
  const [newModName, setNewModName] = useState('');
  const [newModNoun, setNewModNoun] = useState('Ticket');
  const [newModSummary, setNewModSummary] = useState('');
  const [newModStages, setNewModStages] = useState('open, triage, scheduled, resolved');
  const [newModBoard, setNewModBoard] = useState(true);
  const [creatingModule, setCreatingModule] = useState(false);
  const [confirmDeleteModuleKey, setConfirmDeleteModuleKey] = useState<string | null>(null);

  // Create record state
  const [showCreate, setShowCreate] = useState(false);
  const [createModuleKey, setCreateModuleKey] = useState<string>('core.records');
  const [title, setTitle] = useState('');
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  // Edit record state
  const [editingRecord, setEditingRecord] = useState<TenantRecord | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editStatus, setEditStatus] = useState('');
  const [editFieldValues, setEditFieldValues] = useState<Record<string, string>>({});
  const [savingEdit, setSavingEdit] = useState(false);

  // Module custom-field & stage configurator state
  const [schemaModuleKey, setSchemaModuleKey] = useState<string | null>(null);
  const [stageDraft, setStageDraft] = useState('');
  const [boardEnabledDraft, setBoardEnabledDraft] = useState(false);
  const [boardLabelDraft, setBoardLabelDraft] = useState('');
  const [newFieldLabel, setNewFieldLabel] = useState('');
  const [newFieldKey, setNewFieldKey] = useState('');
  const [newFieldType, setNewFieldType] = useState<VariationFieldSpec['type']>('text');
  const [newFieldPlaceholder, setNewFieldPlaceholder] = useState('');
  const [newFieldOptions, setNewFieldOptions] = useState('');
  const [savingSchema, setSavingSchema] = useState(false);
  const [schemaError, setSchemaError] = useState<string | null>(null);

  const selectedDescriptor = useMemo(
    () => catalog.find((v) => v.moduleKey === createModuleKey) ?? catalog[0],
    [catalog, createModuleKey],
  );

  const selectedFields = useMemo(
    () => getMergedFields(selectedDescriptor, modules),
    [selectedDescriptor, modules],
  );

  const editDescriptor = useMemo(() => {
    if (!editingRecord) return null;
    return catalog.find((v) => v.moduleKey === editingRecord.moduleKey) ?? catalog[0];
  }, [catalog, editingRecord]);

  const editFields = useMemo(
    () => (editDescriptor ? getMergedFields(editDescriptor, modules) : []),
    [editDescriptor, modules],
  );

  const activeDescriptor = useMemo(
    () => catalog.find((v) => v.moduleKey === activeModuleKey) ?? null,
    [catalog, activeModuleKey],
  );

  const schemaDescriptor = useMemo(
    () => catalog.find((v) => v.moduleKey === schemaModuleKey) ?? null,
    [catalog, schemaModuleKey],
  );

  const schemaCustomFields = useMemo(() => {
    if (!schemaModuleKey) return [];
    const mod = modules.find((m) => m.moduleKey === schemaModuleKey);
    return extractCustomFieldsFromConfig(mod?.configJson);
  }, [schemaModuleKey, modules]);

  const availableStatuses = useMemo(() => {
    const set = new Set<string>();
    const source = activeDescriptor ? [activeDescriptor] : catalog;
    for (const desc of source) {
      for (const s of desc.statuses) set.add(s);
    }
    for (const rec of records) {
      if (activeModuleKey === 'all' || rec.moduleKey === activeModuleKey) {
        set.add(rec.status);
      }
    }
    return Array.from(set);
  }, [activeDescriptor, activeModuleKey, catalog, records]);

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const myEmail = currentUserEmail.trim().toLowerCase();
    return records.filter((r) => {
      if (activeModuleKey !== 'all' && r.moduleKey !== activeModuleKey) return false;
      if (statusFilter !== 'all' && r.status !== statusFilter) return false;
      if (assignedToMeOnly) {
        const assigned = String(r.dataJson?.assigneeEmail ?? '').trim().toLowerCase();
        if (assigned !== myEmail) return false;
      }
      if (!q) return true;
      return (
        r.title.toLowerCase().includes(q) ||
        r.status.toLowerCase().includes(q) ||
        JSON.stringify(r.dataJson).toLowerCase().includes(q)
      );
    });
  }, [records, activeModuleKey, statusFilter, assignedToMeOnly, currentUserEmail, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredRecords.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedRecords = useMemo(
    () => filteredRecords.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredRecords, safePage],
  );

  const showPipelineBoard =
    viewMode === 'board' && activeDescriptor?.supportsPipelineBoard;

  const handleModuleChange = (nextKey: string) => {
    setCreateModuleKey(nextKey);
    const desc = catalog.find((v) => v.moduleKey === nextKey);
    const defaults: Record<string, string> = {};
    if (desc) {
      for (const f of getMergedFields(desc, modules)) {
        if (f.type === 'select' && f.options?.[0]) {
          defaults[f.key] = f.options[0];
        }
      }
    }
    setFieldValues(defaults);
  };

  const openModuleConfigurator = (spec: VariationDescriptor) => {
    setSchemaError(null);
    if (schemaModuleKey === spec.moduleKey) {
      setSchemaModuleKey(null);
      return;
    }
    setSchemaModuleKey(spec.moduleKey);
    setStageDraft(spec.statuses.join(', '));
    setBoardEnabledDraft(Boolean(spec.supportsPipelineBoard));
    setBoardLabelDraft(spec.boardLabel ?? `${spec.appName} Board`);
  };

  const openEditRecord = (rec: TenantRecord) => {
    const desc = catalog.find((v) => v.moduleKey === rec.moduleKey) ?? catalog[0];
    const merged = getMergedFields(desc, modules);
    const initialVals: Record<string, string> = {};
    for (const f of merged) {
      const existing = rec.dataJson?.[f.key];
      if (existing !== undefined && existing !== null) {
        initialVals[f.key] = String(existing);
      } else if (f.type === 'select' && f.options?.[0]) {
        initialVals[f.key] = f.options[0];
      }
    }
    if (rec.dataJson?.assigneeEmail) {
      initialVals.assigneeEmail = String(rec.dataJson.assigneeEmail);
    }
    setEditingRecord(rec);
    setEditTitle(rec.title);
    setEditStatus(rec.status);
    setEditFieldValues(initialVals);
    setShowCreate(false);
  };

  const handleCreateModuleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newModName.trim()) return;
    const statuses = newModStages
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (statuses.length < 2) return;

    setCreatingModule(true);
    try {
      await onCreateModule({
        appName: newModName.trim(),
        recordNoun: newModNoun.trim() || 'Item',
        domainSummary: newModSummary.trim() || undefined,
        statuses,
        supportsPipelineBoard: newModBoard,
        boardLabel: newModBoard ? `${newModName.trim()} Board` : undefined,
      });
      setNewModName('');
      setNewModSummary('');
      setShowNewModule(false);
    } finally {
      setCreatingModule(false);
    }
  };

  const handleSaveStagesAndBoard = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schemaDescriptor) return;
    setSchemaError(null);
    const parsedStatuses = stageDraft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parsedStatuses.length < 2) {
      setSchemaError('Provide at least 2 comma-separated workflow stages.');
      return;
    }
    setSavingSchema(true);
    try {
      await onSaveModuleSchema(schemaDescriptor.moduleKey, {
        statuses: parsedStatuses,
        supportsPipelineBoard: boardEnabledDraft,
        boardLabel: boardLabelDraft.trim() || undefined,
      });
    } finally {
      setSavingSchema(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    try {
      const cleanedData: Record<string, unknown> = {};
      for (const field of selectedFields) {
        const raw = fieldValues[field.key]?.trim();
        if (raw) {
          cleanedData[field.key] = field.type === 'number' ? Number(raw) : raw;
        } else if (field.type === 'select' && field.options?.[0]) {
          cleanedData[field.key] = field.options[0];
        }
      }
      if (fieldValues.assigneeEmail?.trim()) {
        cleanedData.assigneeEmail = fieldValues.assigneeEmail.trim();
      }

      await onCreateRecord({
        moduleKey: createModuleKey,
        title: title.trim(),
        status: selectedDescriptor.statuses[0],
        dataJson: cleanedData,
      });
      setTitle('');
      setFieldValues({});
      setShowCreate(false);
      setPage(1);
    } finally {
      setSaving(false);
    }
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRecord || !editTitle.trim()) return;
    setSavingEdit(true);
    try {
      const nextData: Record<string, unknown> = { ...(editingRecord.dataJson ?? {}) };
      for (const field of editFields) {
        const raw = editFieldValues[field.key]?.trim();
        if (raw) {
          nextData[field.key] = field.type === 'number' ? Number(raw) : raw;
        } else {
          delete nextData[field.key];
        }
      }
      if (editFieldValues.assigneeEmail?.trim()) {
        nextData.assigneeEmail = editFieldValues.assigneeEmail.trim();
      } else {
        delete nextData.assigneeEmail;
      }

      await onUpdateRecord(editingRecord.id, {
        title: editTitle.trim(),
        status: editStatus,
        dataJson: nextData,
      });
      setEditingRecord(null);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleAddCustomField = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schemaDescriptor) return;
    setSchemaError(null);

    const label = newFieldLabel.trim();
    const key = (newFieldKey.trim() || toFieldKey(label)).replace(/[^a-zA-Z0-9_]/g, '');
    if (!label || !key) {
      setSchemaError('Field label and valid alphanumeric key are required.');
      return;
    }

    const builtInKeys = new Set(schemaDescriptor.fields.map((f) => f.key));
    if (builtInKeys.has(key) || schemaCustomFields.some((f) => f.key === key)) {
      setSchemaError(`Field key "${key}" already exists on ${schemaDescriptor.appName}.`);
      return;
    }

    const parsedOptions =
      newFieldType === 'select'
        ? newFieldOptions
            .split(',')
            .map((o) => o.trim())
            .filter(Boolean)
        : undefined;

    if (newFieldType === 'select' && (!parsedOptions || parsedOptions.length === 0)) {
      setSchemaError('Enter at least one comma-separated option for select fields.');
      return;
    }

    const nextFields: VariationFieldSpec[] = [
      ...schemaCustomFields,
      {
        key,
        label,
        type: newFieldType,
        placeholder: newFieldPlaceholder.trim() || undefined,
        options: parsedOptions,
      },
    ];

    setSavingSchema(true);
    try {
      await onSaveModuleSchema(schemaDescriptor.moduleKey, { customFields: nextFields });
      setNewFieldLabel('');
      setNewFieldKey('');
      setNewFieldPlaceholder('');
      setNewFieldOptions('');
    } finally {
      setSavingSchema(false);
    }
  };

  const handleRemoveCustomField = async (keyToRemove: string) => {
    if (!schemaDescriptor) return;
    setSavingSchema(true);
    try {
      const nextFields = schemaCustomFields.filter((f) => f.key !== keyToRemove);
      await onSaveModuleSchema(schemaDescriptor.moduleKey, { customFields: nextFields });
    } finally {
      setSavingSchema(false);
    }
  };

  const renderFieldInput = (
    field: VariationFieldSpec,
    values: Record<string, string>,
    setValues: React.Dispatch<React.SetStateAction<Record<string, string>>>,
    idPrefix: string,
  ) => {
    if (field.key === 'assigneeEmail') {
      return (
        <Select
          id={`${idPrefix}-${field.key}`}
          value={values.assigneeEmail ?? ''}
          onChange={(e) => setValues((prev) => ({ ...prev, assigneeEmail: e.target.value }))}
          className="w-full"
        >
          <option value="">Unassigned</option>
          {assignableMembers.map((m) => (
            <option key={m.id} value={m.email}>
              {m.displayName} ({m.email})
            </option>
          ))}
        </Select>
      );
    }
    if (field.type === 'select') {
      return (
        <Select
          id={`${idPrefix}-${field.key}`}
          value={values[field.key] ?? field.options?.[0] ?? ''}
          onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
          className="w-full"
        >
          {(field.options ?? []).map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </Select>
      );
    }
    return (
      <Input
        id={`${idPrefix}-${field.key}`}
        type={field.type}
        value={values[field.key] ?? ''}
        onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
        placeholder={field.placeholder ?? 'Optional'}
        required={field.required}
      />
    );
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Variations & Tenant Records"
        description="Plug independent domain variations onto ForgeCore using UI-defined modules, custom stages, fields, assignment alerts, and tenant-scoped CRUD."
        action={
          <div className="flex flex-wrap items-center gap-2">
            {onExtractAiCapture && (
              <Button
                variant="secondary"
                onClick={() => {
                  setShowCreate(false);
                  setShowNewModule(false);
                  setEditingRecord(null);
                  setShowAiCapture((v) => !v);
                }}
              >
                {showAiCapture ? <X className="h-4 w-4" /> : <Sparkles className="h-4 w-4" />}
                <span>
                  {showAiCapture
                    ? 'Close AI'
                    : `AI Capture${
                        aiReviews.filter((r) => r.status === 'pending_review').length > 0
                          ? ` (${aiReviews.filter((r) => r.status === 'pending_review').length})`
                          : ''
                      }`}
                </span>
              </Button>
            )}
            <Button
              variant="secondary"
              onClick={() => {
                setShowCreate(false);
                setShowAiCapture(false);
                setEditingRecord(null);
                setShowNewModule((v) => !v);
              }}
            >
              {showNewModule ? <X className="h-4 w-4" /> : <Layers className="h-4 w-4" />}
              {showNewModule ? 'Close' : 'New Variation'}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setShowNewModule(false);
                setShowAiCapture(false);
                setEditingRecord(null);
                setShowCreate((v) => !v);
              }}
            >
              {showCreate ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {showCreate ? 'Close' : 'New Record'}
            </Button>
          </div>
        }
      />

      {showAiCapture && onExtractAiCapture && onApproveAiReview && onRejectAiReview && (
        <AiCaptureReviewPanel
          catalog={catalog}
          reviews={aiReviews}
          migrationRequired={aiMigrationRequired}
          onClose={() => setShowAiCapture(false)}
          onExtractCapture={onExtractAiCapture}
          onApproveReview={onApproveAiReview}
          onRejectReview={onRejectAiReview}
        />
      )}

      {showNewModule && (
        <Surface>
          <form onSubmit={handleCreateModuleSubmit} className="space-y-4">
            <div className="text-sm font-semibold text-[var(--fc-text)]">
              Create Custom Variation Module
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
              <div className="space-y-1 sm:col-span-4">
                <label htmlFor="mod-name" className="text-xs font-medium text-[var(--fc-muted)]">
                  Variation Name
                </label>
                <Input
                  id="mod-name"
                  value={newModName}
                  onChange={(e) => setNewModName(e.target.value)}
                  placeholder="e.g. FieldDispatch"
                  required
                />
              </div>
              <div className="space-y-1 sm:col-span-3">
                <label htmlFor="mod-noun" className="text-xs font-medium text-[var(--fc-muted)]">
                  Record Noun
                </label>
                <Input
                  id="mod-noun"
                  value={newModNoun}
                  onChange={(e) => setNewModNoun(e.target.value)}
                  placeholder="Work Order"
                  required
                />
              </div>
              <div className="space-y-1 sm:col-span-5">
                <label htmlFor="mod-stages" className="text-xs font-medium text-[var(--fc-muted)]">
                  Workflow Stages (comma-separated)
                </label>
                <Input
                  id="mod-stages"
                  value={newModStages}
                  onChange={(e) => setNewModStages(e.target.value)}
                  placeholder="open, scheduled, in_field, completed"
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-12">
              <div className="space-y-1 sm:col-span-7">
                <label htmlFor="mod-summary" className="text-xs font-medium text-[var(--fc-muted)]">
                  Summary
                </label>
                <Input
                  id="mod-summary"
                  value={newModSummary}
                  onChange={(e) => setNewModSummary(e.target.value)}
                  placeholder="Optional module description"
                />
              </div>
              <label className="flex cursor-pointer items-center gap-2 pb-2 text-xs font-medium text-[var(--fc-text)] sm:col-span-3">
                <input
                  type="checkbox"
                  checked={newModBoard}
                  onChange={(e) => setNewModBoard(e.target.checked)}
                />
                Enable Kanban Board
              </label>
              <div className="sm:col-span-2">
                <Button type="submit" variant="accent" className="w-full" disabled={creatingModule}>
                  {creatingModule ? 'Creating...' : 'Create Module'}
                </Button>
              </div>
            </div>
          </form>
        </Surface>
      )}

      {showCreate && (
        <Surface>
          <form onSubmit={handleCreate} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
              <div className="space-y-1 md:col-span-4">
                <label htmlFor="rec-mod" className="text-xs font-medium text-[var(--fc-muted)]">
                  Variation Module
                </label>
                <Select
                  id="rec-mod"
                  value={createModuleKey}
                  onChange={(e) => handleModuleChange(e.target.value)}
                  className="w-full"
                >
                  {catalog.map((v) => (
                    <option key={v.moduleKey} value={v.moduleKey}>
                      {v.appName}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1 md:col-span-8">
                <label htmlFor="rec-title" className="text-xs font-medium text-[var(--fc-muted)]">
                  {selectedDescriptor.recordNoun} Title
                </label>
                <Input
                  id="rec-title"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={selectedDescriptor.sampleTitlePlaceholder}
                  required
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {selectedFields.map((field) => (
                <div key={field.key} className="space-y-1">
                  <label
                    htmlFor={`field-${field.key}`}
                    className="text-xs font-medium text-[var(--fc-muted)]"
                  >
                    {field.label}
                  </label>
                  {renderFieldInput(field, fieldValues, setFieldValues, 'field')}
                </div>
              ))}
              {!selectedFields.some((f) => f.key === 'assigneeEmail') && (
                <div className="space-y-1">
                  <label htmlFor="field-assigneeEmail" className="text-xs font-medium text-[var(--fc-muted)]">
                    Assigned Member
                  </label>
                  <Select
                    id="field-assigneeEmail"
                    value={fieldValues.assigneeEmail ?? ''}
                    onChange={(e) =>
                      setFieldValues((prev) => ({ ...prev, assigneeEmail: e.target.value }))
                    }
                    className="w-full"
                  >
                    <option value="">Unassigned</option>
                    {assignableMembers.map((m) => (
                      <option key={m.id} value={m.email}>
                        {m.displayName} ({m.email})
                      </option>
                    ))}
                  </Select>
                </div>
              )}
            </div>

            <div className="flex justify-end">
              <Button type="submit" variant="accent" disabled={saving}>
                {saving ? 'Saving...' : `Create ${selectedDescriptor.recordNoun}`}
              </Button>
            </div>
          </form>
        </Surface>
      )}

      {editingRecord && editDescriptor && (
        <Surface>
          <form onSubmit={handleEditSubmit} className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold text-[var(--fc-text)]">
                Edit {editDescriptor.recordNoun} #{editingRecord.id}
              </div>
              <Button size="sm" variant="ghost" onClick={() => setEditingRecord(null)}>
                <X className="h-4 w-4" />
                Cancel
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
              <div className="space-y-1 md:col-span-8">
                <label htmlFor="edit-rec-title" className="text-xs font-medium text-[var(--fc-muted)]">
                  Title
                </label>
                <Input
                  id="edit-rec-title"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1 md:col-span-4">
                <label htmlFor="edit-rec-status" className="text-xs font-medium text-[var(--fc-muted)]">
                  Status
                </label>
                <Select
                  id="edit-rec-status"
                  value={editStatus}
                  onChange={(e) => setEditStatus(e.target.value)}
                  className="w-full"
                >
                  {Array.from(new Set([...editDescriptor.statuses, editingRecord.status])).map((s) => (
                    <option key={s} value={s}>
                      {s.replace(/_/g, ' ')}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {editFields.map((field) => (
                <div key={field.key} className="space-y-1">
                  <label
                    htmlFor={`edit-field-${field.key}`}
                    className="text-xs font-medium text-[var(--fc-muted)]"
                  >
                    {field.label}
                  </label>
                  {renderFieldInput(field, editFieldValues, setEditFieldValues, 'edit-field')}
                </div>
              ))}
              {!editFields.some((f) => f.key === 'assigneeEmail') && (
                <div className="space-y-1">
                  <label htmlFor="edit-field-assigneeEmail" className="text-xs font-medium text-[var(--fc-muted)]">
                    Assigned Member
                  </label>
                  <Select
                    id="edit-field-assigneeEmail"
                    value={editFieldValues.assigneeEmail ?? ''}
                    onChange={(e) =>
                      setEditFieldValues((prev) => ({ ...prev, assigneeEmail: e.target.value }))
                    }
                    className="w-full"
                  >
                    <option value="">Unassigned</option>
                    {assignableMembers.map((m) => (
                      <option key={m.id} value={m.email}>
                        {m.displayName} ({m.email})
                      </option>
                    ))}
                  </Select>
                </div>
              )}
            </div>

            <div className="flex justify-end">
              <Button type="submit" variant="accent" disabled={savingEdit}>
                {savingEdit ? 'Saving...' : 'Save Changes'}
              </Button>
            </div>
          </form>
        </Surface>
      )}

      {/* Pluggable Variation Modules */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {catalog.map((spec) => {
          const stateRow = modules.find((m) => m.moduleKey === spec.moduleKey);
          const enabled = stateRow?.enabled ?? false;
          const customCount = extractCustomFieldsFromConfig(stateRow?.configJson).length;
          return (
            <Surface key={spec.moduleKey} className="flex flex-col justify-between gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-display text-base font-semibold text-[var(--fc-text)]">
                    {spec.appName}
                  </h3>
                  <StatusLabel
                    tone={enabled ? 'success' : 'neutral'}
                    label={enabled ? 'Enabled' : 'Disabled'}
                  />
                </div>
                <p className="text-xs text-[var(--fc-muted)]">{spec.domainSummary}</p>
                <div className="font-mono text-[11px] text-[var(--fc-muted)]">
                  {spec.statuses.join(' → ')}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant={enabled ? 'secondary' : 'primary'}
                  className="flex-1"
                  onClick={() => onToggleModule(spec.moduleKey, !enabled)}
                >
                  {enabled ? 'Disable' : 'Enable'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => openModuleConfigurator(spec)}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  Schema{customCount > 0 ? ` (+${customCount})` : ''}
                </Button>
                {spec.supportsPipelineBoard && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setActiveModuleKey(spec.moduleKey);
                      setStatusFilter('all');
                      setPage(1);
                      setViewMode('board');
                    }}
                  >
                    Open Board
                  </Button>
                )}
                {spec.isCustomModule && (
                  confirmDeleteModuleKey === spec.moduleKey ? (
                    <div className="flex items-center gap-1">
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={async () => {
                          await onDeleteModule(spec.moduleKey);
                          setConfirmDeleteModuleKey(null);
                        }}
                      >
                        Confirm
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setConfirmDeleteModuleKey(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      title="Delete custom module"
                      onClick={() => setConfirmDeleteModuleKey(spec.moduleKey)}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-[var(--fc-error)]" />
                    </Button>
                  )
                )}
              </div>
            </Surface>
          );
        })}
      </div>

      {/* Tenant Custom-Field & Stage Configurator */}
      {schemaDescriptor && (
        <Surface className="space-y-5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="font-display text-base font-semibold text-[var(--fc-text)]">
                Configure Schema & Stages — {schemaDescriptor.appName}
              </h3>
              <p className="text-xs text-[var(--fc-muted)]">
                Customize workflow stages, Kanban board layout, and tenant fields stored in module configuration.
              </p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => setSchemaModuleKey(null)}>
              <X className="h-4 w-4" />
              Close
            </Button>
          </div>

          <form
            onSubmit={handleSaveStagesAndBoard}
            className="grid grid-cols-1 items-end gap-3 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)]/40 p-3.5 sm:grid-cols-12"
          >
            <div className="space-y-1 sm:col-span-5">
              <label htmlFor="cfg-stages" className="text-xs font-medium text-[var(--fc-muted)]">
                Workflow Stages (comma-separated)
              </label>
              <Input
                id="cfg-stages"
                value={stageDraft}
                onChange={(e) => setStageDraft(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1 sm:col-span-3">
              <label htmlFor="cfg-board-label" className="text-xs font-medium text-[var(--fc-muted)]">
                Board Name
              </label>
              <Input
                id="cfg-board-label"
                value={boardLabelDraft}
                onChange={(e) => setBoardLabelDraft(e.target.value)}
                disabled={!boardEnabledDraft}
              />
            </div>
            <label className="flex cursor-pointer items-center gap-2 pb-2 text-xs font-medium text-[var(--fc-text)] sm:col-span-2">
              <input
                type="checkbox"
                checked={boardEnabledDraft}
                onChange={(e) => setBoardEnabledDraft(e.target.checked)}
              />
              Board view
            </label>
            <div className="sm:col-span-2">
              <Button type="submit" size="sm" variant="secondary" className="w-full" disabled={savingSchema}>
                Save Stages
              </Button>
            </div>
          </form>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="space-y-2.5">
              <div className="text-xs font-semibold uppercase tracking-wide text-[var(--fc-muted)]">
                Active Schema Fields
              </div>
              <div className="divide-y divide-[var(--fc-border)] rounded-lg border border-[var(--fc-border)]">
                {schemaDescriptor.fields.map((f) => (
                  <div key={f.key} className="flex items-center justify-between px-3 py-2 text-xs">
                    <div>
                      <span className="font-medium text-[var(--fc-text)]">{f.label}</span>
                      <span className="ml-2 font-mono text-[11px] text-[var(--fc-muted)]">
                        {f.key} · {f.type}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] text-[var(--fc-muted)]">
                      {schemaDescriptor.isCustomModule ? 'Custom' : 'Built-in'}
                    </span>
                  </div>
                ))}
                {!schemaDescriptor.isCustomModule &&
                  schemaCustomFields.map((f) => (
                    <div key={f.key} className="flex items-center justify-between px-3 py-2 text-xs">
                      <div>
                        <span className="font-medium text-[var(--fc-text)]">{f.label}</span>
                        <span className="ml-2 font-mono text-[11px] text-[var(--fc-primary)]">
                          {f.key} · {f.type}
                        </span>
                        {f.options && f.options.length > 0 && (
                          <span className="ml-2 text-[11px] text-[var(--fc-muted)]">
                            [{f.options.join(', ')}]
                          </span>
                        )}
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={savingSchema}
                        aria-label={`Remove ${f.label}`}
                        onClick={() => handleRemoveCustomField(f.key)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-[var(--fc-error)]" />
                      </Button>
                    </div>
                  ))}
              </div>
            </div>

            <form onSubmit={handleAddCustomField} className="space-y-3">
              <div className="text-xs font-semibold uppercase tracking-wide text-[var(--fc-muted)]">
                Add Custom Field
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="cf-label" className="text-xs font-medium text-[var(--fc-muted)]">
                    Field Label
                  </label>
                  <Input
                    id="cf-label"
                    value={newFieldLabel}
                    onChange={(e) => setNewFieldLabel(e.target.value)}
                    placeholder="e.g. Cost Center"
                    required
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="cf-key" className="text-xs font-medium text-[var(--fc-muted)]">
                    Key (optional)
                  </label>
                  <Input
                    id="cf-key"
                    value={newFieldKey}
                    onChange={(e) => setNewFieldKey(e.target.value)}
                    placeholder={newFieldLabel ? toFieldKey(newFieldLabel) : 'cost_center'}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="cf-type" className="text-xs font-medium text-[var(--fc-muted)]">
                    Field Type
                  </label>
                  <Select
                    id="cf-type"
                    value={newFieldType}
                    onChange={(e) =>
                      setNewFieldType(e.target.value as VariationFieldSpec['type'])
                    }
                    className="w-full"
                  >
                    <option value="text">Text</option>
                    <option value="number">Number</option>
                    <option value="select">Select</option>
                    <option value="date">Date</option>
                  </Select>
                </div>
                {newFieldType === 'select' ? (
                  <div className="space-y-1">
                    <label htmlFor="cf-opts" className="text-xs font-medium text-[var(--fc-muted)]">
                      Options (comma-separated)
                    </label>
                    <Input
                      id="cf-opts"
                      value={newFieldOptions}
                      onChange={(e) => setNewFieldOptions(e.target.value)}
                      placeholder="North, South, West"
                      required
                    />
                  </div>
                ) : (
                  <div className="space-y-1">
                    <label htmlFor="cf-ph" className="text-xs font-medium text-[var(--fc-muted)]">
                      Placeholder
                    </label>
                    <Input
                      id="cf-ph"
                      value={newFieldPlaceholder}
                      onChange={(e) => setNewFieldPlaceholder(e.target.value)}
                      placeholder="Optional hint"
                    />
                  </div>
                )}
              </div>

              {schemaError && (
                <div className="text-xs font-medium text-[var(--fc-error)]">{schemaError}</div>
              )}

              <div className="flex justify-end">
                <Button type="submit" variant="primary" size="sm" disabled={savingSchema}>
                  <Plus className="h-3.5 w-3.5" />
                  {savingSchema ? 'Saving...' : 'Add Field'}
                </Button>
              </div>
            </form>
          </div>
        </Surface>
      )}

      {/* Filter & View Switcher */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-[var(--fc-surface-subtle)] p-1">
            <button
              type="button"
              onClick={() => {
                setActiveModuleKey('all');
                setStatusFilter('all');
                setPage(1);
                setViewMode('table');
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                activeModuleKey === 'all'
                  ? 'bg-[var(--fc-surface)] text-[var(--fc-text)] shadow-2xs'
                  : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
              }`}
            >
              All ({records.length})
            </button>
            {catalog.map((v) => (
              <button
                key={v.moduleKey}
                type="button"
                onClick={() => {
                  setActiveModuleKey(v.moduleKey);
                  setStatusFilter('all');
                  setPage(1);
                  if (!v.supportsPipelineBoard) setViewMode('table');
                }}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  activeModuleKey === v.moduleKey
                    ? 'bg-[var(--fc-surface)] text-[var(--fc-text)] shadow-2xs'
                    : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                {v.appName}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant={assignedToMeOnly ? 'primary' : 'secondary'}
              onClick={() => {
                setAssignedToMeOnly((v) => !v);
                setPage(1);
              }}
            >
              <UserCheck className="h-3.5 w-3.5" />
              Assigned to me
            </Button>
            <Input
              type="search"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Search title or field values..."
              aria-label="Search records"
              className="w-44 sm:w-52"
            />
            <Select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              className="text-xs"
            >
              <option value="all">All statuses</option>
              {availableStatuses.map((s) => (
                <option key={s} value={s}>
                  {s.replace(/_/g, ' ')}
                </option>
              ))}
            </Select>

            {activeDescriptor?.supportsPipelineBoard && (
              <div className="flex items-center gap-1 rounded-lg bg-[var(--fc-surface-subtle)] p-1">
                <button
                  type="button"
                  onClick={() => setViewMode('table')}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                    viewMode === 'table'
                      ? 'bg-[var(--fc-surface)] text-[var(--fc-text)] shadow-2xs'
                      : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                  }`}
                >
                  <Table2 className="h-3.5 w-3.5" />
                  Table
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('board')}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                    viewMode === 'board'
                      ? 'bg-[var(--fc-surface)] text-[var(--fc-text)] shadow-2xs'
                      : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                  }`}
                >
                  <Columns3 className="h-3.5 w-3.5" />
                  {activeDescriptor.boardLabel ?? 'Pipeline Board'}
                </button>
              </div>
            )}
          </div>
        </div>

        {filteredRecords.length === 0 ? (
          <EmptyState
            title="No records match this filter"
            description="Create a record or clear filters to view tenant-scoped records."
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  if (searchQuery || statusFilter !== 'all' || assignedToMeOnly) {
                    setSearchQuery('');
                    setStatusFilter('all');
                    setAssignedToMeOnly(false);
                  } else {
                    if (activeModuleKey !== 'all') handleModuleChange(activeModuleKey);
                    setShowCreate(true);
                  }
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                {searchQuery || statusFilter !== 'all' || assignedToMeOnly
                  ? 'Clear Filters'
                  : 'Create First Record'}
              </Button>
            }
          />
        ) : showPipelineBoard && activeDescriptor ? (
          <div
            className={`grid grid-cols-1 gap-4 md:grid-cols-2 ${
              activeDescriptor.statuses.length >= 5 ? 'xl:grid-cols-5' : 'xl:grid-cols-4'
            }`}
          >
            {activeDescriptor.statuses.map((stage) => {
              const stageRecords = filteredRecords.filter((r) => r.status === stage);
              return (
                <Surface
                  key={stage}
                  className="flex flex-col gap-3 bg-[var(--fc-surface-subtle)] p-3.5"
                >
                  <div className="flex items-center justify-between px-1">
                    <span className="font-mono text-xs font-semibold uppercase tracking-wide text-[var(--fc-text)]">
                      {stage.replace(/_/g, ' ')}
                    </span>
                    <span className="font-mono text-xs text-[var(--fc-muted)]">
                      {stageRecords.length}
                    </span>
                  </div>
                  <div className="space-y-2.5">
                    {stageRecords.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-[var(--fc-border)] p-4 text-center text-xs text-[var(--fc-muted)]">
                        No {activeDescriptor.recordNoun.toLowerCase()}s in stage
                      </div>
                    ) : (
                      stageRecords.map((rec) => {
                        const summary = formatRecordFields(rec.dataJson);
                        return (
                          <div
                            key={rec.id}
                            className="space-y-2.5 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] p-3 shadow-2xs"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="text-sm font-medium text-[var(--fc-text)]">
                                {rec.title}
                              </div>
                              <span className="shrink-0 font-mono text-[11px] text-[var(--fc-muted)]">
                                #{rec.id}
                              </span>
                            </div>
                            {summary && (
                              <div className="text-xs text-[var(--fc-muted)]">{summary}</div>
                            )}
                            <div className="flex items-center justify-between gap-1.5 pt-1">
                              <Select
                                aria-label={`Move stage for ${rec.title}`}
                                value={rec.status}
                                onChange={(e) => onUpdateRecordStatus(rec.id, e.target.value)}
                                className="min-h-[30px] flex-1 py-0.5 text-xs"
                              >
                                {activeDescriptor.statuses.map((s) => (
                                  <option key={s} value={s}>
                                    {s.replace(/_/g, ' ')}
                                  </option>
                                ))}
                              </Select>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={`Edit ${rec.title}`}
                                onClick={() => openEditRecord(rec)}
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={`Delete ${rec.title}`}
                                onClick={() => onDeleteRecord(rec.id)}
                              >
                                <Trash2 className="h-3.5 w-3.5 text-[var(--fc-error)]" />
                              </Button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </Surface>
              );
            })}
          </div>
        ) : (
          <Surface className="overflow-hidden p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] text-xs font-medium text-[var(--fc-muted)]">
                  <tr>
                    <th className="px-5 py-2.5">ID</th>
                    <th className="px-5 py-2.5">Record</th>
                    <th className="px-5 py-2.5">Module</th>
                    <th className="px-5 py-2.5">Status</th>
                    <th className="px-5 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--fc-border)]">
                  {pagedRecords.map((rec) => {
                    const spec =
                      catalog.find((v) => v.moduleKey === rec.moduleKey) ?? catalog[0];
                    const summary = formatRecordFields(rec.dataJson);
                    return (
                      <tr key={rec.id} className="hover:bg-[var(--fc-surface-subtle)]/40">
                        <td className="px-5 py-3 font-mono text-xs text-[var(--fc-muted)]">
                          #{rec.id}
                        </td>
                        <td className="px-5 py-3">
                          <div className="font-medium text-[var(--fc-text)]">{rec.title}</div>
                          {summary && (
                            <div className="text-xs text-[var(--fc-muted)]">{summary}</div>
                          )}
                        </td>
                        <td className="px-5 py-3 text-xs text-[var(--fc-muted)]">{spec.appName}</td>
                        <td className="px-5 py-3">
                          <Select
                            aria-label={`Status for ${rec.title}`}
                            value={rec.status}
                            onChange={(e) => onUpdateRecordStatus(rec.id, e.target.value)}
                            className="min-h-[34px] py-1 text-xs"
                          >
                            {Array.from(new Set([...spec.statuses, rec.status])).map((s) => (
                              <option key={s} value={s}>
                                {s}
                              </option>
                            ))}
                          </Select>
                        </td>
                        <td className="px-5 py-3 text-right">
                          <div className="inline-flex items-center gap-1">
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Edit ${rec.title}`}
                              onClick={() => openEditRecord(rec)}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Delete ${rec.title}`}
                              onClick={() => onDeleteRecord(rec.id)}
                            >
                              <Trash2 className="h-3.5 w-3.5 text-[var(--fc-error)]" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {totalPages > 1 && (
              <div className="flex items-center justify-between border-t border-[var(--fc-border)] px-5 py-3 text-xs text-[var(--fc-muted)]">
                <span>
                  Showing {(safePage - 1) * PAGE_SIZE + 1}–
                  {Math.min(safePage * PAGE_SIZE, filteredRecords.length)} of {filteredRecords.length}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={safePage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </Surface>
        )}
      </div>
    </div>
  );
};
