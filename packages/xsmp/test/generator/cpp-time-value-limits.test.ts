import { expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EsaCdkGenerator } from '@xsmp/profile-esa-cdk';
import { XsmpSdkGenerator } from '@xsmp/profile-xsmp-sdk';
import { TasMdkGenerator } from 'xsmp-tas-mdk';
import { setClangFormat } from '@xsmp/core/generator';
import { createProfileGeneratorTestContext, cleanupProfileGeneratorTestContext, parseProfileGeneratorFixture, generateProfileTree } from '../profile-generator-test-utils.js';

test.each([XsmpSdkGenerator, EsaCdkGenerator, TasMdkGenerator])('%s emits typed temporal limits with the required includes', async Generator => {
    const context = await createProfileGeneratorTestContext();
    try {
        const document = await parseProfileGeneratorFixture(context, 'time-value-limits.xsmpcat');
        setClangFormat(false);
        const output = await generateProfileTree(context, new Generator(context.services.shared), document, 'time-value-limits-');
        const readHeader = (name: string) => fs.readFileSync(path.join(output, Generator === TasMdkGenerator ? 'include-gen' : 'src-gen', `timelimits/${name}.h`), 'utf8');
        const durationMinimum = 'std::numeric_limits<::Smp::Duration>::lowest()';
        const dateMinimum = 'std::numeric_limits<::Smp::DateTime>::lowest()';
        const header = readHeader('Values');
        expect(header).toContain('#include <limits>');
        for (const name of ['MinimumDuration', 'duration']) expect(header).toContain(`${name}{${durationMinimum}}`);
        for (const name of ['MinimumDate', 'date']) expect(header).toContain(`${name}{${dateMinimum}}`);
        for (const name of ['AdjacentDuration', 'AdjacentDate']) expect(header).toContain(`${name}{-9223372036854775807L}`);
        for (const name of ['MaximumDuration', 'MaximumDate']) expect(header).toContain(`${name}{9223372036854775807L}`);
        expect(header).toContain('Zero{0L}');
        expect(header).not.toContain('-9223372036854775808L');
        for (const [name, minimum] of [['InArray', durationMinimum], ['InStructure', dateMinimum], ['ParametersGen', durationMinimum]]) {
            const nestedHeader = readHeader(name);
            expect(nestedHeader).toContain('#include <limits>');
            expect(nestedHeader).toContain(minimum);
        }
        expect(readHeader('ParametersGen')).toContain(dateMinimum);
        const regularHeader = readHeader('RegularValues');
        expect(regularHeader).not.toContain('#include <limits>');
        expect(regularHeader).not.toContain('numeric_limits');
    } finally {
        setClangFormat(true);
        await cleanupProfileGeneratorTestContext(context);
    }
});
