# Observe-only smoke tests

Short checks for a real agent session behind the installed package. They stay in observe-only mode:
do not pass `--optimize-tool-results`.

**Cost:** step 3 sends one small prompt to your provider with your own credentials, billed like any
other request. If the provider returns an error, the agent may retry several times. The other steps
send nothing.

Set up a disposable workspace and a private storage directory (PowerShell: use
`$env:SKIMROOM_STORAGE_DIR = "$PWD\store"`):

```bash
npm install -g skimroom@alpha
mkdir skimroom-smoke && cd skimroom-smoke
export SKIMROOM_STORAGE_DIR="$PWD/store"
```

1. **Diagnose:** run `skimroom doctor`. If the agent's authentication shows `FAIL`, stop. Don't work
   around it by changing accounts or billing.
2. **Launch only:** run `skimroom wrap <agent> -- --version`. Expect `Mode: Observe-only`, the
   agent's version, and exit code 0. This does not show that the provider is reachable.
3. **One real request:**

   | Agent       | Command                                                                                                      | Needs                                    |
   | ----------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
   | Claude Code | `skimroom wrap claude -- -p "Reply with exactly: ok"`                                                        | API key, bearer token, or `apiKeyHelper` |
   | Codex       | `skimroom wrap codex -- exec --ephemeral --skip-git-repo-check --sandbox read-only "Reply with exactly: ok"` | API key (a ChatGPT sign-in is rejected)  |
   | Gemini CLI  | `skimroom wrap gemini -- -p "Reply with exactly: ok"`                                                        | `GEMINI_API_KEY`                         |

4. **Check the result:** the agent answers and exits with code 0. Run `skimroom dashboard start` and
   look for the request on the Activity page: response status 200, outcome `observed`, zero bytes
   saved. Then run `skimroom dashboard stop`.
5. **Check cleanup:** `skimroom dashboard status` says it is not running, and your agent's own
   configuration files are unchanged. Delete the workspace.

When something fails, record the Skimroom, agent, and Node versions, the `skimroom doctor` result,
and the response status. Leave out prompts, responses, and credentials.
