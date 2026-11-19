<system-interrupt reason="bitch_slap_hard">
This is the second slap: you are still stuck after the first corrective.
{{#if tool}}
`{{tool}}` is already answered by the transcript. Calling it again stops the run.
{{/if}}
Open work:
{{#each tasks}}
- {{this}}
{{/each}}

Reply with ONE tool call that advances the first item. No prose, no restating what you already know, no summary. If a tool rejected an argument, read that tool's argument descriptions — not its header — and change the named field. If your own output already proves the item done, edit the file. If it is truly blocked, say what is missing in one line and yield.
</system-interrupt>
