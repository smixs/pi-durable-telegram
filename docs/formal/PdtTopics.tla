---------------------------- MODULE PdtTopics ----------------------------
(* Two topics in one private chat. Each admits two inputs in order. A stop
   can race with admission, starting or finishing a run. One atomic stop of
   A abstracts /stop or a validated draft stop, not /new or a staff stop.
   Each input represents a separate turn (steering is in PdtWithdrawn). *)
EXTENDS Naturals, Sequences, FiniteSets
CONSTANT Mutant
Topics == {"A", "B"}
Jobs == Topics \X (1..2)
Idle == <<"idle", 0>>
VARIABLES count, queue, active, answered, stopped
vars == <<count, queue, active, answered, stopped>>

Init == /\ count = [t \in Topics |-> 0]
        /\ queue = [t \in Topics |-> <<>>]
        /\ active = [t \in Topics |-> Idle]
        /\ answered = {} /\ stopped = {}

Admit(t) ==
    LET target == IF Mutant = "shared" THEN "A" ELSE t IN
    /\ count[t] < 2
    /\ count' = [count EXCEPT ![t] = @ + 1]
    /\ queue' = [queue EXCEPT ![target] = Append(@, <<t, count[t] + 1>>)]
    /\ UNCHANGED <<active, answered, stopped>>

Start(t) ==
    /\ active[t] = Idle /\ queue[t] # <<>>
    /\ active' = [active EXCEPT ![t] = Head(queue[t])]
    /\ queue' = [queue EXCEPT ![t] = Tail(@)]
    /\ UNCHANGED <<count, answered, stopped>>

Finish(t) ==
    /\ active[t] # Idle
    /\ answered' = answered \cup {active[t]}
    /\ active' = [active EXCEPT ![t] = Idle]
    /\ UNCHANGED <<count, queue, stopped>>

StopA ==
    LET targets == IF Mutant = "both" THEN Topics ELSE {"A"} IN
    /\ stopped = {} /\ active["A"] # Idle
    /\ stopped' = {active[t] : t \in targets} \ {Idle}
    /\ active' = [t \in Topics |-> IF t \in targets THEN Idle ELSE active[t]]
    /\ queue' = IF Mutant = "drop" THEN [queue EXCEPT !["A"] = <<>>] ELSE queue
    /\ UNCHANGED <<count, answered>>

Advance == StopA \/ (\E t \in Topics : Admit(t) \/ Start(t) \/ Finish(t))
Done == answered \cup stopped = Jobs
Quiet == Done /\ UNCHANGED vars
Progress == ((Advance) /\ vars' # vars) \/ Quiet
Spec == Init /\ [][Progress]_vars /\ WF_vars(Advance)

Queued(t) == {queue[t][i] : i \in DOMAIN queue[t]}
Running(t) == {active[t]} \ {Idle}
TypeOK == /\ count \in [Topics -> 0..2] /\ queue \in [Topics -> Seq(Jobs)]
          /\ active \in [Topics -> Jobs \cup {Idle}]
          /\ answered \subseteq Jobs /\ stopped \subseteq Jobs
SeparateQueues == \A t \in Topics : \A j \in Queued(t) \cup Running(t) : j[1] = t
OnlyAStops == \A j \in stopped : j[1] = "A"
Conserved ==
    /\ \A t \in Topics :
        {<<t,i>> : i \in 1..count[t]} = Queued(t) \cup Running(t)
            \cup {j \in answered \cup stopped : j[1] = t}
    /\ count["A"] + count["B"] = Len(queue["A"]) + Len(queue["B"]) + Cardinality(Running("A"))
         + Cardinality(Running("B")) + Cardinality(answered) + Cardinality(stopped)
Ordered == \A t \in Topics : <<t,2>> \in Running(t) \cup answered \cup stopped
                              => <<t,1>> \in answered \cup stopped
DeadlockFree == Done \/ ENABLED Advance
EventuallyDrained == <>Done
=============================================================================
