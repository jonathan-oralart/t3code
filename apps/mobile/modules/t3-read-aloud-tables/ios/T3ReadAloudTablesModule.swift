import ExpoModulesCore

public final class T3ReadAloudTablesModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3ReadAloudTables")

    // Whether tables now draw highlights by the word; false leaves their whole-table tint.
    Function("install") { T3InstallReadAloudTables() }
  }
}
