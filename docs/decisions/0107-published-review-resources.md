# 0107 - Honor the published resources for substantive review

The isolated live contract review read only the complete evidence artifact and still timed out at 180 seconds.
Its configured reviewer budget was overridden by a fixed short-classification profile.
The CLI interrupted the work and began a report-only continuation before the document judgment could finish.

Contract alignment now uses the reviewer's published model tier, effort, duration and cost budget.
The independent evidence scope and report contract remain unchanged.
The role's duration is a ceiling rather than an allocation to consume.
No arbitrary document-size rule or hidden classification timeout replaces the configured review resources.

The regression publishes a 17-minute reviewer budget and observes the requested timeout on both harnesses.
The previous implementation reproduced a 180,000ms request instead of the configured 1,020,000ms.
The integration assertions also verify that the published effort reaches the reviewer.
