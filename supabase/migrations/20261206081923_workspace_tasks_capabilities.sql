-- Enum values must be committed before they can be referenced by the next migration.
alter type public.workspace_capability add value if not exists 'tasks_view';
alter type public.workspace_capability add value if not exists 'tasks_edit';
