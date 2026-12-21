# Security smoke test input: a source that starts with a local literal but evaluates to the variable.
module "conditional" {
  source  = "./modules" != "" ? var.module_source : "./modules"
  version = "1.0.0"
}
