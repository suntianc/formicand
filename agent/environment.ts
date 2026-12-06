/**
 * A personal Agent started from inside Formicand, say by a command Formicand's
 * Agent runs, inherits the settings Formicand hands its own processes: its
 * model connection, data home and Pi directory. They belong to the other
 * application, so the personal Agent drops them and sets its own.
 */
export function dropInheritedSettings(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env))
    if ((name.startsWith("FORMICAND_") && !name.startsWith("FORMICAND_AGENT_")) || name.startsWith("PI_"))
      delete env[name];
}
