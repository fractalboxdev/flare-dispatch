#!/usr/bin/env -S node --experimental-strip-types --no-warnings
// `fd local`: mameko's `<cli>`, built as `fd`, runs this executable from PATH (FD-IFC-084, MAMEKO-REL-039).
import { main } from "../src/main.ts";

main(process.argv.slice(2));
