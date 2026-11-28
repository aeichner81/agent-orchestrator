# Sample spec: tip calculator

A tiny spec used for demo and smoke runs of Agent Relay.

## Problem
People splitting a restaurant bill want to know the tip, the total and what each person owes.

## Acceptance criteria
- AC-1: Given a bill and a tip percentage, the tip is returned, rounded to cents.
- AC-2: Given a bill and a tip percentage, the total is the bill plus the tip.
- AC-3: Given a total and a number of people, each person's share is returned, and the shares add up to the total exactly.
- AC-4: Given a negative bill, a negative tip percentage or fewer than 1 person, a clear error is returned.
- AC-5: Given `tip <bill> <percent> [people]` on the command line, the tip, total and shares are printed.

## Out of scope
Currencies other than ones with two decimal places, and saving history.
