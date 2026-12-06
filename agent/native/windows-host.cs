// The personal Agent's native host on Windows. The Node service calls it to
// seal secrets with the user's Windows data protection key before writing
// them to the data home; only this Windows account can open them again.
//
//   formicand-agent-host secret protect     stdin: secret, stdout: sealed bytes
//   formicand-agent-host secret unprotect   stdin: sealed bytes, stdout: secret
//
// Exit codes: 0 done, 2 usage, 1 any other failure.
using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;

static class Host
{
    static readonly byte[] Purpose = Encoding.UTF8.GetBytes("Formicand Agent secret");

    static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args.Length != 2 || args[0] != "secret" || (args[1] != "protect" && args[1] != "unprotect"))
        {
            Console.Error.WriteLine("用法：formicand-agent-host secret protect|unprotect");
            return 2;
        }
        byte[] input;
        using (var stdin = Console.OpenStandardInput())
        using (var buffer = new MemoryStream())
        {
            stdin.CopyTo(buffer);
            input = buffer.ToArray();
        }
        if (input.Length == 0)
        {
            Console.Error.WriteLine("密钥不能为空");
            return 1;
        }
        byte[] output;
        try
        {
            output = args[1] == "protect"
                ? ProtectedData.Protect(input, Purpose, DataProtectionScope.CurrentUser)
                : ProtectedData.Unprotect(input, Purpose, DataProtectionScope.CurrentUser);
        }
        catch (CryptographicException error)
        {
            Console.Error.WriteLine("Windows 数据保护失败：" + error.Message);
            return 1;
        }
        using (var stdout = Console.OpenStandardOutput()) stdout.Write(output, 0, output.Length);
        return 0;
    }
}
