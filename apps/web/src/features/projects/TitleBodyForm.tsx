import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Stack } from "@astryxdesign/core/Stack";
import type { Issue } from "@orrery/contract";
import type { FormEvent, ReactNode } from "react";
import { useState } from "react";
import { TextField } from "../../lib/fields.tsx";
import { IssueMentionTextArea } from "./IssueMentionTextArea.tsx";

export interface TitleBodyFormProps {
  idPrefix: string;
  titleLabel: string;
  bodyLabel: string;
  bodyRows: number;
  submitLabel: string;
  submitIcon?: ReactNode;
  fallbackError: string;
  initialTitle?: string;
  initialBody?: string;
  latestTitle?: string;
  latestBody?: string;
  extraDirty?: boolean;
  extraConflict?: boolean;
  conflictTitle?: string;
  conflictDescription?: string;
  onReloadLatest?: () => void;
  resetOnSuccess?: boolean;
  mentionIssues?: readonly Issue[];
  /** Project whose attachment endpoint receives files dropped into the editor. */
  projectId?: string;
  /** Optional extra fields rendered between the title and body inputs. */
  extraFields?: ReactNode;
  /** When set, renders a "Create more" checkbox on creation forms. */
  createMore?: { value: boolean; onChange: (value: boolean) => void };
  /** An extra action, such as Cancel, shown beside the submit button. */
  secondaryAction?: ReactNode;
  onSubmit: (values: { title: string; body: string }) => Promise<void>;
}

export function TitleBodyForm({
  idPrefix,
  titleLabel,
  bodyLabel,
  bodyRows,
  submitLabel,
  submitIcon,
  fallbackError,
  initialTitle = "",
  initialBody = "",
  latestTitle,
  latestBody,
  extraDirty = false,
  extraConflict = false,
  conflictTitle,
  conflictDescription,
  onReloadLatest,
  resetOnSuccess = false,
  mentionIssues,
  projectId,
  extraFields,
  createMore,
  secondaryAction,
  onSubmit,
}: TitleBodyFormProps) {
  const [title, setTitle] = useState(initialTitle);
  const [body, setBody] = useState(initialBody);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  const isDirty = title !== initialTitle || body !== initialBody || extraDirty;
  const hasConflict =
    (latestTitle !== undefined && latestTitle !== initialTitle) ||
    (latestBody !== undefined && latestBody !== initialBody) ||
    extraConflict;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await onSubmit({ title, body });
      if (resetOnSuccess) {
        setTitle("");
        setBody("");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallbackError);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)}>
      <FormLayout>
        {hasConflict && (
          <Stack data-editor-conflict-warning="">
            <Banner
              status="warning"
              title={conflictTitle ?? "Updated elsewhere while you were editing"}
              description={
                conflictDescription ??
                (isDirty
                  ? "Your unsaved edits are preserved. Saving will overwrite the latest version."
                  : "Reload to see the latest version before saving.")
              }
              endContent={
                onReloadLatest !== undefined ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    label="Reload latest"
                    onClick={onReloadLatest}
                  />
                ) : undefined
              }
            />
          </Stack>
        )}
        <TextField
          label={titleLabel}
          id={`${idPrefix}-title`}
          htmlName="title"
          value={title}
          onChange={setTitle}
          required
          maxLength={200}
          width="100%"
        />

        {extraFields}

        <IssueMentionTextArea
          label={bodyLabel}
          id={`${idPrefix}-body`}
          htmlName="body"
          value={body}
          onChange={setBody}
          rows={bodyRows}
          {...(mentionIssues !== undefined ? { issues: mentionIssues } : {})}
          {...(projectId !== undefined ? { projectId } : {})}
        />
        {createMore !== undefined && (
          <CheckboxInput
            label="Create more"
            description="Keep this page open and clear the fields for another entry."
            value={createMore.value}
            onChange={createMore.onChange}
          />
        )}
        {error !== undefined && <Banner status="error" role="alert" title={error} />}
        <Stack direction="horizontal" hAlign="start" gap={2}>
          <Button
            type="submit"
            isDisabled={submitting}
            isLoading={submitting}
            label={submitLabel}
            {...(submitIcon === undefined ? {} : { icon: submitIcon })}
            variant="primary"
          />
          {secondaryAction}
        </Stack>
      </FormLayout>
    </form>
  );
}
