let verbose = false,
	literal = false;
const files = [];
for (const arg of process.argv.slice(2)) {
	if (literal) files.push(arg);
	else if (arg === "--") literal = true;
	else if (arg === "--verbose") verbose = true;
	else if (arg.startsWith("-")) process.exit(2);
	else files.push(arg);
}
console.log(JSON.stringify({ verbose, files }));
