# Security smoke test input: reached through climb.tf if a local source could leave the repository.
module "remote" {
  source  = "127.0.0.1:47123/acme/escape/aws"
  version = "1.0.0"
}
