class FilesController < ApplicationController
  def list
    # ruleid: lyzard.ruby.injection
    system("ls " + params[:dir])
  end

  def list_escaped
    # ok: lyzard.ruby.injection
    system("ls " + Shellwords.escape(params[:dir]))
  end

  def search
    # ruleid: lyzard.ruby.injection
    User.find_by_sql("SELECT * FROM users WHERE name = '#{params[:name]}'")
  end

  def restore
    # ruleid: lyzard.ruby.injection
    Marshal.load(cookies[:session])
  end

  def download
    # ok: lyzard.ruby.injection
    send_file("reports/summary.pdf")
  end
end
