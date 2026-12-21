---------------------------- MODULE PdtWithdrawn ----------------------------
(* A bounded ordering model for /new (and direct helper abort) versus /stop.
   One active run, a separately admitted queued input before or during the command,
   a preexisting steer already in the run, and an input whose sender requested keep.
   Report means the contents of one successful command reply, not Telegram delivery
   under crash or transport failure. Transcript writes and summary truncation are
   outside this model. See docs/formal/README.md in pi-durable-telegram. *)
EXTENDS FiniteSets
CONSTANTS SnapshotReport, DropStopQueue, LoseSteer

QueuedInputs == {"early", "late"}
Keep == {"keep"}
Steered == {"steered"}
Inputs == QueuedInputs \cup Keep \cup Steered

VARIABLES phase, command, arrived, queue, steer, snapshot, dropped, receipt, shown, answered
vars == <<phase, command, arrived, queue, steer, snapshot, dropped, receipt, shown, answered>>

Init ==
    /\ phase = "running" /\ command = "none"
    /\ arrived = Keep \cup Steered /\ queue = Keep /\ steer = Steered
    /\ snapshot = {} /\ dropped = {} /\ receipt = {} /\ shown = {} /\ answered = {}

Admit(input) ==
    /\ phase \in {"running", "stopping", "committed"}
    /\ input = (IF phase = "running" THEN "early" ELSE "late")
    /\ input \notin arrived
    /\ arrived' = arrived \cup {input} /\ queue' = queue \cup {input}
    /\ UNCHANGED <<phase, command, steer, snapshot, dropped, receipt, shown, answered>>

Begin(kind) ==
    /\ phase = "running" /\ phase' = "stopping" /\ command' = kind
    /\ snapshot' = queue \ Keep
    /\ UNCHANGED <<arrived, queue, steer, dropped, receipt, shown, answered>>

AbortConversation ==
    /\ phase = "stopping" /\ command = "new" /\ phase' = "committed"
    /\ dropped' = queue \ Keep /\ queue' = queue \ dropped'
    /\ receipt' = IF SnapshotReport THEN snapshot ELSE dropped'
    /\ steer' = {}
    /\ UNCHANGED <<command, arrived, snapshot, shown, answered>>

StopRun ==
    /\ phase = "stopping" /\ command = "stop" /\ phase' = "committed"
    /\ steer' = {}
    /\ queue' = (IF DropStopQueue THEN queue \cap Keep ELSE queue)
                 \cup (IF LoseSteer THEN {} ELSE steer)
    /\ UNCHANGED <<command, arrived, snapshot, dropped, receipt, shown, answered>>

Reply ==
    /\ phase = "committed" /\ phase' = "answered"
    /\ shown' = receipt
    /\ UNCHANGED <<command, arrived, queue, steer, snapshot, dropped, receipt, answered>>

Continue ==
    /\ phase = "answered" /\ phase' = "done"
    /\ answered' = queue /\ queue' = {}
    /\ UNCHANGED <<command, arrived, steer, snapshot, dropped, receipt, shown>>

AdmitEarly == Admit("early")
AdmitLate == Admit("late")
BeginNew == Begin("new")
BeginStop == Begin("stop")
Advance == AdmitEarly \/ AdmitLate \/ BeginNew \/ BeginStop \/ AbortConversation \/ StopRun \/ Reply \/ Continue
Quiet == phase = "done" /\ UNCHANGED vars
Progress == ((Advance) /\ vars' # vars) \/ Quiet
Spec == Init /\ [][Progress]_vars /\ WF_vars(Advance)
ProgressLeadsToDone == <>(phase = "done")
DeadlockFree == phase = "done" \/ ENABLED Advance

TypeOK ==
    /\ phase \in {"running", "stopping", "committed", "answered", "done"}
    /\ command \in {"none", "new", "stop"}
    /\ arrived \subseteq Inputs /\ queue \subseteq arrived /\ steer \subseteq Steered
    /\ snapshot \subseteq QueuedInputs /\ dropped \subseteq QueuedInputs
    /\ receipt \subseteq QueuedInputs /\ shown \subseteq QueuedInputs /\ answered \subseteq Inputs

ExactReport == (phase \in {"answered", "done"} /\ command = "new") => shown = dropped
NoPhantomReport == shown \subseteq dropped /\ (shown \cap answered = {})
StopPreservesInputs == (phase \in {"committed", "answered", "done"} /\ command = "stop")
                        => arrived = queue \cup answered
KeptIsNeverWithdrawn == Keep \subseteq queue \cup answered
=============================================================================
