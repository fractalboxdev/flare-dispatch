#!/usr/bin/env -S node --experimental-strip-types --no-warnings
// `fd-ci-local`: runs a repository's CI through a local control plane and the device executor (specs/interfaces.md
// FD-IFC-121). The tool's home is the checkout this file lives in, wherever the command is invoked from.
import { main } from "../src/main.ts";

main();
