# Security smoke test input: a module source taken from a variable, which Trivy resolves with its default.
variable "module_source" {
  default = "127.0.0.1:47123/acme/from-variable/aws"
}

module "from_variable" {
  source  = var.module_source
  version = "1.0.0"
}
