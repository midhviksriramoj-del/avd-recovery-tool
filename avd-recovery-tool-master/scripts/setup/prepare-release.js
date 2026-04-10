const fs = require("fs");
const path = require("path");
const readline = require("readline");

const packageJsonPath = path.resolve(__dirname, "../../package.json");

function askQuestion(rl, question) {
  return new Promise((resolve) => rl.question(question, resolve));
}

function asPromptLabel(label, currentValue) {
  return `${label} [${currentValue}]: `;
}

function isValidSemver(version) {
  return /^\d+\.\d+\.\d+([-.][0-9A-Za-z.-]+)?$/.test(version);
}

async function askWithDefault(rl, label, currentValue) {
  const answer = (await askQuestion(rl, asPromptLabel(label, currentValue))).trim();
  return answer || currentValue;
}

async function main() {
  const packageRaw = fs.readFileSync(packageJsonPath, "utf8");
  const pkg = JSON.parse(packageRaw);

  pkg.build = pkg.build || {};

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    console.log("\nManual release details");
    console.log("Press Enter to keep current value.\n");

    let nextVersion = await askWithDefault(rl, "Version", pkg.version || "1.0.0");
    while (!isValidSemver(nextVersion)) {
      console.log("Invalid version format. Use semver like 1.2.3 or 1.2.3-beta.1");
      nextVersion = await askWithDefault(rl, "Version", pkg.version || "1.0.0");
    }

    const nextProductName = await askWithDefault(
      rl,
      "EXE Product Name",
      pkg.build.productName || "AVD Recovery Tool"
    );
    const nextDescription = await askWithDefault(
      rl,
      "File Description",
      pkg.description || "Virtual Computer Self-Healing Desktop Recovery Tool"
    );
    const nextAuthor = await askWithDefault(
      rl,
      "Company/Author",
      pkg.author || "Naveen Kumar Chary"
    );
    const nextCopyright = await askWithDefault(
      rl,
      "Copyright",
      pkg.build.copyright || "Copyright (c) 2026 Naveen Kumar Chary"
    );

    pkg.version = nextVersion;
    pkg.description = nextDescription;
    pkg.author = nextAuthor;
    pkg.build.productName = nextProductName;
    pkg.build.copyright = nextCopyright;

    fs.writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

    console.log("\npackage.json updated:");
    console.log(`- version: ${pkg.version}`);
    console.log(`- build.productName: ${pkg.build.productName}`);
    console.log(`- description: ${pkg.description}`);
    console.log(`- author: ${pkg.author}`);
    console.log(`- build.copyright: ${pkg.build.copyright}`);
  } finally {
    rl.close();
  }
}

main().catch((error) => {
  console.error("Failed to prepare release metadata:", error);
  process.exit(1);
});
