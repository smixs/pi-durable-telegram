--------------------------- MODULE HistoryIndex ---------------------------
(***************************************************************************)
(* The history index catch-up (src/plugins/history/index-db.ts).           *)
(*                                                                         *)
(* Source: pi-durable mints entry ids in memory (mintId) and commits them  *)
(* later in a transaction that stamps commit_seq; commits may come out of  *)
(* id order (InOrder = FALSE).                                             *)
(* Index: tables "main" (what search reads) and "next" (the staging        *)
(* generation built after an extract_version change). Each worker is an    *)
(* index process (live plugin, cli build-index) running catchUp:           *)
(*   Read   = resolve the target, read its cursor, read the source rows    *)
(*            after it (one snapshot), outside any index transaction;      *)
(*   Commit = one index transaction: re-check the target and watermark,   *)
(*            INSERT OR IGNORE the documents, move the cursor; on a sweep  *)
(*            (every K calls, and always on the swap) also INSERT OR       *)
(*            IGNORE every committed entry with commit_seq > wm and id <=  *)
(*            the cursor and move wm to the source's max(commit_seq); when *)
(*            the staging generation has caught up, swap it in for main;   *)
(*   Fail   = an exception after some records: rollback, nothing stays.    *)
(* Mutant switches reproduce the defects the invariants must catch.        *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    MaxId,          \* source entries 1..MaxId
    Parts,          \* documents per entry: (entry_id, part) is the unique key
    Batch,          \* catchUp limit
    Workers,        \* index processes
    MaxVersion,     \* extract versions 1..MaxVersion; the deployed code moves up
    MaxGen,         \* bound on generations created (state constraint)
    InOrder,        \* TRUE: the source commits entries in id order
    CursorBy,       \* "id": the code; "seq": (commit_seq, id), the proposal for (g) not taken
    Sweep,          \* TRUE: the code after 2r, the id cursor plus a commit_seq watermark sweep for (g)
    M_CursorFirst,  \* mutant: the cursor commits in its own transaction before the documents
    M_NoIgnore,     \* mutant: INSERT without OR IGNORE, a repeated batch duplicates
    M_EarlyPublish, \* mutant: staging is swapped in before it has caught up
    M_InPlace,      \* the code before this stage: drop the old generation, rebuild in place
    M_WmFirst,      \* mutant: the sweep commits the watermark before the entries it found
    M_NoWmCheck     \* mutant: a batch read before another process swept commits anyway

Ids == 1..MaxId
DocKeys == Ids \X Parts
Tables == {"main", "next"}
Versions == 1..MaxVersion
NoKey == <<0, 0>>

VARIABLES
    nextId, inflight, seqOf, nextSeq,   \* source
    codeVer,                            \* the extract version of the deployed code
    tbl,                                \* index tables
    pc, wver, tgt, tgen, from, rows,    \* workers
    rwm                                 \* the watermark read with the cursor

src == <<nextId, inflight, seqOf, nextSeq>>
wrk == <<pc, wver, tgt, tgen, from, rows, rwm>>
vars == <<src, codeVer, tbl, wrk>>

Committed == {i \in Ids : seqOf[i] > 0}
Key(i) == IF CursorBy = "seq" THEN <<seqOf[i], i>> ELSE <<0, i>>
Less(a, b) == a[1] < b[1] \/ (a[1] = b[1] /\ a[2] < b[2])
Covered(t, i) == ~Less(tbl[t].cur, Key(i))
\* what the code claims the index holds: everything under the cursor, and with the id cursor and commits out of id
\* order only what committed up to the last sweep's watermark (g); the tail after it waits for the next sweep
Seen(t, i) == Covered(t, i) /\ (InOrder \/ CursorBy = "seq" \/ ~Sweep \/ seqOf[i] <= tbl[t].wm)
MaxSeq == nextSeq - 1
EmptyDocs == [k \in DocKeys |-> 0]
NewGen == IF tbl.main.gen > tbl.next.gen THEN tbl.main.gen + 1 ELSE tbl.next.gen + 1
Fresh(v) == [exists |-> TRUE, gen |-> NewGen, ver |-> v, cur |-> NoKey, wm |-> 0, docs |-> EmptyDocs, mixed |-> FALSE]
Absent == [exists |-> FALSE, gen |-> 0, ver |-> 0, cur |-> NoKey, wm |-> 0, docs |-> EmptyDocs, mixed |-> FALSE]

\* the source rows a worker reads: up to Batch committed entries after `c`, in cursor order
Rows(c) ==
    LET avail == {i \in Committed : Less(c, Key(i))}
    IN {i \in avail : Cardinality({j \in avail : Less(Key(j), Key(i))}) < Batch}
MaxKey(R) == Key(CHOOSE i \in R : \A j \in R : ~Less(Key(i), Key(j)))

Insert(docs, R) ==
    [k \in DocKeys |->
        IF k[1] \in R
        THEN IF M_NoIgnore THEN (IF docs[k] < 2 THEN docs[k] + 1 ELSE 2)
             ELSE (IF docs[k] = 0 THEN 1 ELSE docs[k])
        ELSE docs[k]]

\* which table a process of extract version v writes: main when it is of v, else staging
Target(v) == IF tbl.main.ver = v THEN "main" ELSE "next"

TypeOK ==
    /\ nextId \in 1..(MaxId + 1)
    /\ inflight \subseteq Ids
    /\ seqOf \in [Ids -> 0..(MaxId + 1)]
    /\ codeVer \in Versions
    /\ pc \in [Workers -> {"closed", "idle", "read", "half"}]
    /\ \A t \in Tables : tbl[t].docs \in [DocKeys -> 0..2] /\ tbl[t].wm \in 0..MaxSeq

Init ==
    /\ nextId = 1 /\ inflight = {} /\ seqOf = [i \in Ids |-> 0] /\ nextSeq = 1
    /\ codeVer = 1
    /\ tbl = [t \in Tables |-> Absent]
    /\ pc = [w \in Workers |-> "closed"]
    /\ wver = [w \in Workers |-> 1]
    /\ tgt = [w \in Workers |-> "main"]
    /\ tgen = [w \in Workers |-> 0]
    /\ from = [w \in Workers |-> NoKey]
    /\ rows = [w \in Workers |-> {}]
    /\ rwm = [w \in Workers |-> 0]

(* ---------------------------- source ---------------------------------- *)
Mint ==
    /\ nextId <= MaxId
    /\ inflight' = inflight \cup {nextId}
    /\ nextId' = nextId + 1
    /\ UNCHANGED <<seqOf, nextSeq, codeVer, tbl, wrk>>

\* one durable commit: one or two entries share a commit_seq
SourceCommit(S) ==
    /\ S # {} /\ S \subseteq inflight /\ Cardinality(S) <= 2
    /\ InOrder => \A i \in S, j \in inflight \ S : i < j
    /\ seqOf' = [i \in Ids |-> IF i \in S THEN nextSeq ELSE seqOf[i]]
    /\ nextSeq' = nextSeq + 1
    /\ inflight' = inflight \ S
    /\ UNCHANGED <<nextId, codeVer, tbl, wrk>>

Deploy ==
    /\ codeVer < MaxVersion
    /\ codeVer' = codeVer + 1
    /\ UNCHANGED <<src, tbl, wrk>>

(* ---------------------------- index ----------------------------------- *)
\* a process restarts (or crashes and comes back) with the deployed code
Restart(w) ==
    /\ pc' = [pc EXCEPT ![w] = "closed"]
    /\ wver' = [wver EXCEPT ![w] = codeVer]
    /\ UNCHANGED <<src, codeVer, tbl, tgt, tgen, from, rows, rwm>>

\* HistoryIndex.open, one transaction, at every process start (catchUp repeats it when staging is gone):
\* a missing index is created; a process of another version prepares staging
Open(w) ==
    /\ pc[w] \in {"closed", "idle"}
    /\ LET v == wver[w] IN
       tbl' = CASE ~tbl.main.exists -> [tbl EXCEPT !.main = Fresh(v)]
                [] tbl.main.ver = v -> tbl
                [] M_InPlace -> [tbl EXCEPT !.main = Fresh(v)]
                [] tbl.next.exists /\ tbl.next.ver = v -> tbl
                [] OTHER -> [tbl EXCEPT !.next = Fresh(v)]
    /\ pc' = [pc EXCEPT ![w] = "idle"]
    /\ UNCHANGED <<src, codeVer, wver, tgt, tgen, from, rows, rwm>>

\* catchUp, outside a transaction: target, its cursor and watermark (one row), the source rows after it
Read(w) ==
    /\ pc[w] = "idle"
    /\ LET t == IF M_InPlace THEN "main" ELSE Target(wver[w]) IN
       /\ tbl[t].exists
       /\ M_InPlace \/ tbl[t].ver = wver[w]     \* another version's staging: Open replaces it first
       /\ tgt' = [tgt EXCEPT ![w] = t]
       /\ tgen' = [tgen EXCEPT ![w] = tbl[t].gen]
       /\ from' = [from EXCEPT ![w] = tbl[t].cur]
       /\ rows' = [rows EXCEPT ![w] = Rows(tbl[t].cur)]
       /\ rwm' = [rwm EXCEPT ![w] = tbl[t].wm]
    /\ pc' = [pc EXCEPT ![w] = "read"]
    /\ UNCHANGED <<src, codeVer, tbl, wver>>

\* the staging generation has caught up: it replaces main in the same transaction
Publishes(w, nextCur) ==
    /\ tgt[w] = "next"
    /\ M_EarlyPublish \/ (Cardinality(rows[w]) < Batch /\ ~Less(nextCur, tbl.main.cur))

\* catchUp, the index transaction; s: this is a sweeping call (every K calls of a process). The code decides it
\* when the call starts; nothing between Read and Commit depends on it, so the model chooses it here.
Commit(w, s) ==
    /\ pc[w] = "read"
    /\ LET t == tgt[w]
           R == rows[w]
           newCur == IF R # {} /\ Less(tbl[t].cur, MaxKey(R)) THEN MaxKey(R) ELSE tbl[t].cur  \* max(cursor, last)
           pub == Publishes(w, newCur)
           sweeps == Sweep /\ (s \/ pub)                \* every K calls, and always on the swap
           \* the sweep reads the source inside the transaction, after the batch moved the cursor
           found == IF sweeps THEN {i \in Committed : seqOf[i] > tbl[t].wm /\ ~Less(newCur, Key(i))} ELSE {}
           newWm == IF sweeps THEN MaxSeq ELSE tbl[t].wm
           moved == [tbl[t] EXCEPT !.cur = newCur, !.wm = newWm,
                                   !.mixed = @ \/ (R # {} /\ tbl[t].ver # wver[w])]
           wrote == [moved EXCEPT !.docs = Insert(tbl[t].docs, R \cup found)]
           valid == M_InPlace \/ (Target(wver[w]) = t /\ tbl[t].exists /\ tbl[t].gen = tgen[w]
                                   /\ (M_NoWmCheck \/ tbl[t].wm = rwm[w]))
       IN IF ~valid
          THEN /\ tbl' = tbl /\ pc' = [pc EXCEPT ![w] = "idle"]          \* rollback, retry later
               /\ UNCHANGED rows
          ELSE IF M_CursorFirst
          THEN /\ tbl' = [tbl EXCEPT ![t] = [moved EXCEPT !.docs = tbl[t].docs]]   \* cursor alone
               /\ rows' = [rows EXCEPT ![w] = R \cup found]
               /\ pc' = [pc EXCEPT ![w] = "half"]
          ELSE IF M_WmFirst /\ sweeps
          THEN /\ tbl' = [tbl EXCEPT ![t] = [moved EXCEPT !.docs = Insert(tbl[t].docs, R)]]  \* wm before found
               /\ rows' = [rows EXCEPT ![w] = found]
               /\ pc' = [pc EXCEPT ![w] = "half"]
          ELSE /\ tbl' = IF pub
                         THEN [main |-> wrote, next |-> Absent]
                         ELSE [tbl EXCEPT ![t] = wrote]
               /\ pc' = [pc EXCEPT ![w] = "idle"]
               /\ UNCHANGED rows
    /\ UNCHANGED <<src, codeVer, wver, tgt, tgen, from, rwm>>

\* mutants M_CursorFirst, M_WmFirst: the documents follow in a second transaction (a restart loses them)
CommitDocs(w) ==
    /\ pc[w] = "half"
    /\ tbl' = [tbl EXCEPT ![tgt[w]].docs = Insert(@, rows[w])]
    /\ pc' = [pc EXCEPT ![w] = "idle"]
    /\ UNCHANGED <<src, codeVer, wver, tgt, tgen, from, rows, rwm>>

\* an exception after some records of the batch: the transaction rolls back
Fail(w) ==
    /\ pc[w] = "read"
    /\ pc' = [pc EXCEPT ![w] = "idle"]
    /\ UNCHANGED <<src, codeVer, tbl, wver, tgt, tgen, from, rows, rwm>>

Next ==
    \/ Mint \/ Deploy
    \/ \E S \in SUBSET inflight : SourceCommit(S)
    \/ \E w \in Workers : Restart(w) \/ Open(w) \/ Read(w) \/ (\E s \in BOOLEAN : Commit(w, s)) \/ CommitDocs(w) \/ Fail(w)

Spec == Init /\ [][Next]_vars

Sym == Permutations(Workers)

GenBound == tbl.main.gen <= MaxGen /\ tbl.next.gen <= MaxGen

(* ---------------------------- invariants ------------------------------ *)
\* (a) every source entry under the published cursor (and, (g), committed up to its last sweep) is in the
\*     index exactly once
InvA == tbl.main.exists =>
    \A i \in Committed : Seen("main", i) => \A p \in Parts : tbl.main.docs[<<i, p>>] = 1

\* no (entry_id, part) is ever stored twice, in any generation
InvNoDup == \A t \in Tables : \A k \in DocKeys : tbl[t].docs[k] <= 1

\* (b) a cursor, published or staging, never runs ahead of committed documents
InvB == \A t \in Tables : tbl[t].exists =>
    \A i \in Ids : seqOf[i] > 0 /\ Seen(t, i) => \A p \in Parts : tbl[t].docs[<<i, p>>] >= 1

\* (v) a generation holds the documents of its own extract version only
InvVOneVersion == \A t \in Tables : ~tbl[t].mixed

\* (v) search never loses its tables, and a new generation replaces main only when it covers at least
\*     as much as the old one did: until then the old generation is read whole
PropV == [][ /\ (tbl.main.exists => tbl'.main.exists)
             /\ (tbl.main.exists /\ tbl'.main.ver # tbl.main.ver => ~Less(tbl'.main.cur, tbl.main.cur))
          ]_vars

\* what the published cursor covers only grows within a generation
PropCursorMonotone == [][ tbl.main.exists /\ tbl'.main.ver = tbl.main.ver => ~Less(tbl'.main.cur, tbl.main.cur) ]_vars
\* vacuity: a fully built new generation does get published (check.sh expects this to be violated)
NeverSwapped == ~(tbl.main.ver = MaxVersion /\ MaxVersion > 1 /\ tbl.main.cur[2] = MaxId)
\* vacuity of (g): a sweep does pass an entry committed after one with a larger id, under the published cursor
\* (check.sh expects this to be violated)
NeverSweptLate == ~(\E i, j \in Committed : i < j /\ seqOf[i] > seqOf[j] /\ seqOf[i] <= tbl.main.wm
                                         /\ Covered("main", j) /\ \A p \in Parts : tbl.main.docs[<<i, p>>] = 1)
=============================================================================
