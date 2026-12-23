# 4. The language model picks a tool and nothing else

**Decision.** The model maps a question to a tool. The server writes the answer from the tool's result.

**Why.** Checking a generated sentence for invented facts is hard, and one missed case tells a hungry person their food was
delivered. If the model never writes, there is nothing to check. It still earns its place by understanding questions in
any language.

**Cost.** Answers are less chatty.
