import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { useHotkeys } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { SelectableCard } from "@astryxdesign/core/SelectableCard";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { type FormEvent, useState } from "react";
import { sessionQuery } from "../features/accounts/index.ts";
import {
  createIssueComment,
  issueCommentsQuery,
  issuesQuery,
  MentionMarkdown,
  PriorityBadge,
  updateIssue,
} from "../features/projects/index.ts";
import { type ProjectIssue, useAllProjects } from "../features/shell/index.ts";
import { DialogActions } from "../lib/DialogActions.tsx";
import { Link } from "../lib/Link.tsx";
import { LoadingRows } from "../lib/LoadingRows.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";
import { relativeTime } from "../lib/time.ts";

export const Route = createFileRoute("/review")({
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.fetchQuery(sessionQuery);
    if (!session.signedIn) throw redirect({ to: "/signin" });
  },
  component: ReviewQueuePage,
});

const byOldest = (a: ProjectIssue, b: ProjectIssue) =>
  a.issue.updatedAt.localeCompare(b.issue.updatedAt);

function ReviewQueuePage() {
  const { data: session } = useQuery(sessionQuery);
  const { issues, isPending } = useAllProjects();
  const me = session?.signedIn === true ? session.humanId : undefined;
  const inReview = issues.filter(({ issue }) => issue.status === "review").toSorted(byOldest);
  const mine = inReview.filter(({ issue }) => issue.assignee?.humanId === me);
  const others = inReview.filter(({ issue }) => issue.assignee?.humanId !== me);
  const queue = [...mine, ...others];
  const [selectedId, setSelectedId] = useState<string>();
  const selectedIndex = Math.max(
    0,
    queue.findIndex(({ issue }) => issue.id === selectedId),
  );
  const selected = queue[selectedIndex];

  const subtitle =
    queue.length === 0
      ? "Nothing is waiting."
      : mine.length === 0
        ? `${queue.length} waiting.`
        : `${queue.length} waiting. Start with the ${mine.length} that ${mine.length === 1 ? "is" : "are"} on you.`;

  function move(step: number) {
    const next = queue[Math.min(queue.length - 1, Math.max(0, selectedIndex + step))];
    if (next !== undefined) setSelectedId(next.issue.id);
  }

  return (
    <Stack gap={5} data-wide-page="" data-review-page="">
      <PageHeader title="Review queue" subtitle={isPending ? "Fetching the queue…" : subtitle} />
      {isPending ? (
        <LoadingRows />
      ) : selected === undefined ? (
        <Stack padding={4} data-all-clear="">
          <EmptyState
            icon={<Icon icon={Check} />}
            title="All clear"
            description="Finished work shows up here for you to check."
            headingLevel={2}
          />
        </Stack>
      ) : (
        <Stack data-review-columns="">
          <Stack gap={2}>
            <QueueGroup
              label={`Waiting on you  ·  ${mine.length}`}
              isMine
              items={mine}
              selectedId={selected.issue.id}
              onSelect={setSelectedId}
            />
            <QueueGroup
              label={`Everyone else  ·  ${others.length}  ·  oldest first`}
              items={others}
              selectedId={selected.issue.id}
              onSelect={setSelectedId}
            />
          </Stack>
          <ReviewDetail
            key={selected.issue.id}
            item={selected}
            position={`${selectedIndex + 1} of ${queue.length}`}
            onMove={move}
          />
        </Stack>
      )}
    </Stack>
  );
}

function QueueGroup({
  label,
  isMine = false,
  items,
  selectedId,
  onSelect,
}: {
  label: string;
  isMine?: boolean;
  items: ProjectIssue[];
  selectedId: string;
  onSelect: (issueId: string) => void;
}) {
  if (items.length === 0) return undefined;
  return (
    <Stack gap={2}>
      <Stack data-review-group={isMine ? "mine" : "others"}>
        <Text type="supporting" weight="semibold" color="inherit">
          {label}
        </Text>
      </Stack>
      {items.map(({ issue }) => (
        <SelectableCard
          key={issue.id}
          label={`${issue.identifier} ${issue.title}`}
          isSelected={issue.id === selectedId}
          onChange={() => onSelect(issue.id)}
          padding={4}
        >
          <Stack gap={2}>
            <Stack direction="horizontal" justify="between" vAlign="center" gap={2}>
              <Text type="supporting" color="secondary">
                {issue.identifier}
              </Text>
              <PriorityBadge priority={issue.priority} />
            </Stack>
            <Text type="body" color="primary">
              {issue.title}
            </Text>
            <Text type="supporting" color="secondary">
              {issue.updatedBy.displayName} · {relativeTime(issue.updatedAt)}
            </Text>
          </Stack>
        </SelectableCard>
      ))}
    </Stack>
  );
}

function ReviewDetail({
  item: { issue, project },
  position,
  onMove,
}: {
  item: ProjectIssue;
  position: string;
  onMove: (step: number) => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const { data: comments = [] } = useQuery(issueCommentsQuery(issue.id));
  const [busy, setBusy] = useState(false);
  const [sendingBack, setSendingBack] = useState(false);
  const author = issue.updatedBy.displayName;
  const note = comments.findLast((comment) => comment.author.agentId != null) ?? comments.at(-1);
  const canDecide = project.accessLevel !== "read";

  async function setStatus(status: "done" | "review" | "in_progress") {
    await updateIssue(issue.id, { status });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: issuesQuery(project.id).queryKey }),
      queryClient.invalidateQueries({ queryKey: ["my-work"] }),
    ]);
  }

  async function accept() {
    if (busy || !canDecide) return;
    setBusy(true);
    try {
      await setStatus("done");
      toast({
        body: "Accepted. Nicely done.",
        endContent: (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            label="Undo"
            onClick={() => void setStatus("review")}
          />
        ),
      });
    } catch (error) {
      toast({
        body: error instanceof Error ? error.message : "Could not accept the work.",
        type: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  // Single keys, as drawn in the footer; they stay quiet while typing or in the dialog.
  useHotkeys([
    { keys: "j", isDisabled: sendingBack, onPress: () => onMove(1) },
    { keys: "k", isDisabled: sendingBack, onPress: () => onMove(-1) },
    { keys: "a", isDisabled: sendingBack || !canDecide, onPress: () => void accept() },
    {
      keys: "s",
      isDisabled: sendingBack || !canDecide,
      onPress: (event) => {
        event.preventDefault();
        setSendingBack(true);
      },
    },
  ]);

  return (
    <Card padding={6}>
      <Stack gap={4}>
        <Stack direction="horizontal" justify="between" vAlign="center" gap={2}>
          <Text type="body" weight="semibold" color="primary">
            {author} handed this off {relativeTime(issue.updatedAt)}
          </Text>
          <Token label={position} size="sm" />
        </Stack>
        <Link to="/issues/$issueId" params={{ issueId: issue.id }} color="primary">
          <Heading level={2} color="inherit">
            {issue.title}
          </Heading>
        </Link>
        <Text type="supporting" color="secondary">
          {issue.identifier} · {project.name}
        </Text>
        {issue.body !== "" && (
          <Stack gap={2}>
            <Text type="supporting" weight="semibold" color="secondary">
              What was asked
            </Text>
            <MentionMarkdown projectId={project.id}>{issue.body}</MentionMarkdown>
          </Stack>
        )}
        {note !== undefined && (
          <Stack gap={2}>
            <Text type="supporting" weight="semibold" color="secondary">
              {note.author.displayName}'s note
            </Text>
            <MentionMarkdown projectId={project.id}>{note.body}</MentionMarkdown>
          </Stack>
        )}
        <Divider />
        <Stack direction="horizontal" justify="between" vAlign="center" gap={3} wrap="wrap">
          <Text type="supporting" color="secondary">
            J and K to move · A to accept · S to send back
          </Text>
          {canDecide && (
            <Stack direction="horizontal" gap={2}>
              <Button
                type="button"
                variant="secondary"
                label="Send back"
                onClick={() => setSendingBack(true)}
              />
              <Button
                type="button"
                variant="primary"
                label="Accept"
                icon={<Icon icon={Check} />}
                isLoading={busy}
                onClick={() => void accept()}
              />
            </Stack>
          )}
        </Stack>
      </Stack>
      {sendingBack && (
        <SendBackDialog
          author={author}
          onClose={() => setSendingBack(false)}
          onSend={async (body) => {
            await createIssueComment(issue.id, { body });
            await setStatus("in_progress");
            toast({ body: "Sent back with your note." });
          }}
        />
      )}
    </Card>
  );
}

function SendBackDialog({
  author,
  onClose,
  onSend,
}: {
  author: string;
  onClose: () => void;
  onSend: (note: string) => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending || note.trim() === "") return;
    setSending(true);
    setError(undefined);
    try {
      await onSend(note);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the work back.");
      setSending(false);
    }
  }

  return (
    <Dialog isOpen onOpenChange={onClose} purpose="form" width="30rem" padding={6}>
      <Stack gap={4}>
        <DialogHeader title={`Send this back to ${author}?`} onOpenChange={onClose} />
        <Text as="p" display="block" type="body" color="secondary">
          It will pick the work back up with your note. Be as specific as you like.
        </Text>
        <form onSubmit={(event) => void onSubmit(event)}>
          <Stack gap={4}>
            <StackItem size="fill">
              <TextArea
                label="What should change?"
                placeholder={`A sentence or two is plenty. ${author} will read it.`}
                value={note}
                onChange={setNote}
                rows={3}
              />
            </StackItem>
            {error !== undefined && <Banner status="error" role="alert" title={error} />}
            <DialogActions onCancel={onClose}>
              <Button type="submit" variant="primary" label="Send back" isLoading={sending} />
            </DialogActions>
          </Stack>
        </form>
      </Stack>
    </Dialog>
  );
}
