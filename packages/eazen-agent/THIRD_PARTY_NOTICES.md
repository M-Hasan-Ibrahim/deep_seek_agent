# Third-party notices

Eazen Agent is an independent distribution. It is **not** affiliated with, endorsed by or
sponsored by DeepSeek or by the OpenCode project. "DeepSeek" and "OpenCode" are names of their
respective owners and are used here only to describe what the software uses.

## OpenCode

Eazen Agent installs and runs the unmodified OpenCode agent engine from the official npm packages
`opencode-ai` and `opencode-linux-*` (version 1.19.6), https://github.com/anomalyco/opencode.
The files `engine/plugin/*` in this package are an OpenCode plugin written for Eazen Agent.

```
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The OpenCode engine binaries bundle further open-source components; see the OpenCode
repository for their licenses.

## DeepSeek API

Inference is provided by the DeepSeek API (https://api-docs.deepseek.com) under DeepSeek's own
terms of service, using the API key you supply. Eazen Agent does not include any DeepSeek software.

## Node.js built-in modules

The launcher uses only Node.js built-in modules (including `node:crypto`, which is backed by
OpenSSL, and `node:sqlite`). It has no other runtime dependencies besides `opencode-ai`.
