import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { renderErrorsMarkdown } from "../lib/errors/render-docs";

writeFileSync(resolve("docs/errors.md"), renderErrorsMarkdown());
