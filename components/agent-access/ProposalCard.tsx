import { View, StyleSheet } from "react-native";
import { Card } from "@/components/ui/card";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { spacing } from "@/constants/design-tokens";
import type { AgentTemplateProposal } from "@/shared/agent-access";

type Props = {
  proposal: AgentTemplateProposal;
  submittedAt?: string;
  imported?: boolean;
  outcome?: "pending" | "approved" | "rejected" | "none";
  busy: boolean;
  exerciseNames: Record<string, string>;
  onImport: () => void;
  onReject?: () => void;
  onRetryEvent?: () => void;
  error?: string;
  cardId?: string;
};

export function ProposalCard({ proposal, submittedAt, imported, outcome = imported ? "approved" : "pending", busy, exerciseNames, onImport, onReject, onRetryEvent, error, cardId }: Props) {
  const hasMissingExercise = proposal.template.exercises.some(({ exerciseId }) => !exerciseNames[exerciseId]);
  return (
    <Card variant="outline" testID={`agent-proposal-card${cardId ? `-${cardId}` : ""}`}>
      <Text variant="caption">TEMPLATE PROPOSAL</Text>
      <Text variant="title" testID="agent-proposal-name">{proposal.template.name}</Text>
      {proposal.template.notes ? <Text variant="caption" testID="agent-proposal-notes">{proposal.template.notes}</Text> : null}
      {submittedAt ? <Text variant="caption">Received {new Date(submittedAt).toLocaleTimeString()}</Text> : null}
      <View style={styles.list}>
        {proposal.template.exercises.map((exercise, index) => {
          const name = exerciseNames[exercise.exerciseId];
          return (
            <Text key={`${exercise.exerciseId}-${index}`} variant="caption" accessibilityLabel={`${name || "Unavailable exercise"}, ${exercise.targetSets} sets of ${exercise.targetReps} reps, ${exercise.restSeconds} seconds rest.`} testID={name ? "agent-proposal-exercise" : "agent-proposal-missing-exercise"}>
              {index + 1}. {name || `Unavailable exercise (${exercise.exerciseId})`} · {exercise.targetSets} sets · {exercise.targetReps} reps · {exercise.restSeconds}s rest
            </Text>
          );
        })}
      </View>
      {hasMissingExercise ? <Text variant="caption" testID="agent-proposal-library-warning">Import blocked: one or more exercises are no longer in your exercise library.</Text> : null}
      {outcome === "approved" ? <Text variant="body" testID="agent-proposal-approved">✓ Approved · Added to Templates</Text> : null}
      {outcome === "rejected" ? <Text variant="body" testID="agent-proposal-rejected">Rejected · No changes made</Text> : null}
      <ProposalError error={error} outcome={outcome} busy={busy} onRetryEvent={onRetryEvent} />
      {outcome === "pending" ? (
        <View style={styles.actions} testID="agent-proposal-approve">
          <Button
            label={busy ? "Importing…" : "Approve"} accessibilityLabel={`Approve template ${proposal.template.name}`} onPress={onImport}
            disabled={busy || hasMissingExercise} loading={busy} testID="agent-import-proposal"
          />
          {onReject ? <Button label="Reject" variant="outline" accessibilityLabel={`Reject template ${proposal.template.name}`} onPress={onReject} disabled={busy} testID="agent-proposal-reject" /> : null}
        </View>
      ) : null}
    </Card>
  );
}

function ProposalError({ error, outcome, busy, onRetryEvent }: Pick<Props, "error" | "outcome" | "busy" | "onRetryEvent">) {
  if (!error) return null;
  return (
    <>
      <Text variant="caption" testID="agent-proposal-error">{error}</Text>
      {outcome !== "pending" && onRetryEvent ? <Button label="Retry sending event" variant="outline" onPress={onRetryEvent} disabled={busy} testID="agent-proposal-retry-event" /> : null}
    </>
  );
}

const styles = StyleSheet.create({
  list: { gap: spacing.xs, marginVertical: spacing.base },
  actions: { gap: spacing.sm },
});
