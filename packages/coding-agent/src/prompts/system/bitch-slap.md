<system-interrupt reason="bitch_slap">
You are stuck: {{detail}}.
{{#if tool}}Do not call `{{tool}}` again in this run: the answer it expects is already in the transcript.
{{/if}}
Open work:
{{#each tasks}}
- {{this}}
{{/each}}
Stop restating what you already know. Take the next concrete action now:
- If your own output already proves the fix, edit the file.
- If a verification failed, change the code, not the probe.
- If a tool rejected or ignored an argument, read that tool's argument descriptions — not just
  its one-line summary — and change the field it names.
- If you are blocked, name exactly what is missing and yield.

Do not run the same probe again, and do not repeat your reasoning in the answer.
</system-interrupt>
